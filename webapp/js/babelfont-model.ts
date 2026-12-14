/**
 * Babelfont Object Model
 *
 * This module provides an object-oriented facade over the raw babelfontJson data.
 * All objects are lightweight wrappers that read/write directly to the underlying
 * JSON structure using getters and setters - no data duplication.
 *
 * This allows:
 * - Type-safe object manipulation in JavaScript/TypeScript
 * - Rich methods on classes (e.g., path.insertNode())
 * - Direct synchronous access from Python via Pyodide's JsProxy system
 */

import {
    sparseRenameBlockedMessage,
    sparseRenameBlockers
} from './sparse-rename';
import { type RustCompileOptions } from './rust-kernel';
import {
    closeRustDoc,
    copyRustDoc,
    createRustDocArrayProxyAtPath,
    createRustDocRootView,
    getRustDocBackend,
    getRustDocHandle,
    getRustDocPath,
    openRustDoc,
    registerRustDocForGC,
    retainRustDocToken,
    runRustMoveAnchorAndCascade,
    runRustMoveNodeAndCascade,
    runRustOutlineCompatibility,
    runRustPreflightManualComponentConversion,
    runRustRecomposeCascade,
    runRustRecomposeCascadeWithDiff,
    runRustRecomposeForKerningGroupMembership,
    runRustRecomposeForKerningPair,
    runRustSetLsbAndCascade,
    runRustSetRsbAndCascade,
    runRustSetWidthAndCascade,
    unregisterRustDocForGC
} from './rust-doc-store';
import type { Babelfont } from './babelfont';
import type {
    RustBatchDrawingTarget,
    RustBatchMetadata,
    RustBatchResult
} from './font-manager';
import {
    describeDrawingStationViolation,
    RestingDrawingWriteError,
    toRestingDrawingJson
} from './resting-drawing-json';
import { glyphDataIndex, type GlyphDataSearchResult } from './glyph-data';
import {
    glyphHasQaIssues,
    glyphQaLabels,
    toGlyphQaMessages,
    type GlyphQaMessage
} from './auto-qa/auto-qa-matcher';
import {
    FIP001_BOOLEAN_KEY,
    FIP001_BOOLEAN_SUBTRACTION,
    GLYPHS_ATTR_KEY,
    glyphsAttrFromFormatSpecific,
    pathHasSubtractionFlag
} from './path-boolean-flag';
import { runBridgeTransaction } from './bridge-transaction';

export {
    FIP001_BOOLEAN_KEY,
    FIP001_BOOLEAN_SUBTRACTION,
    GLYPHS_ATTR_KEY,
    pathHasSubtractionFlag
};
import { assertModelMutationAllowed } from './model-mutation-policy';
import type {
    FilesystemPlugin,
    StationTopologyGate
} from './filesystem-plugins/filesystem-plugin';
import { applyGlyphRenameUiContext } from './rename-glyphs-ui-context';
import { assertGlyphRenamePreflight } from './rename-glyphs-preflight';
import { applyGlyphDeleteUiContext } from './delete-glyphs-ui-context';
import {
    generateStableId,
    topologyEqualsForNodes
} from './drawing-geometry-ydoc';
import {
    countDeletedGlyphTokensInFeatureCode,
    collectFeatureLinesReferencingDeletedGlyphs,
    stripDeletedGlyphTokensFromClassCode,
    commentOutFeatureLinesReferencingDeletedGlyphs,
    buildAffectedKerningKeys,
    flattenKerningMap,
    forEachKerningPair,
    kerningPairIsAffected,
    filterKerningMap,
    type GlyphDeletePreflight
} from './delete-glyphs-preflight';
import {
    getKerningOperandKeys,
    resolveKerningValueForGlyphPair
} from './kerning-utils';
import { recordCompileBenchRecomposition } from './compile-bench-probe';

export type { GlyphDeletePreflight };

export { generateStableId };

/** Ensure a node has an id, generating one if absent. Returns the id. */
function ensureNodeId(node: { id?: string }): string {
    if (!node.id) {
        node.id = generateStableId();
    }
    return node.id;
}

/**
 * Ensure every Node, Path, Component, Anchor, and Guide in the font has a stable `id`.
 * Called after font load / deserialization. Ids are generated for any element missing one;
 * existing ids are preserved. These ids support editor selection and the indexed-map
 * Y.Doc schema for shapes, anchors, and guides.
 *
 * Mutates the raw font data in place. Does NOT record change-log entries — this is
 * a load-time normalization, not an edit.
 */
export function ensureStableIds(
    fontData: Record<string, unknown> | null | undefined
): void {
    if (!fontData || typeof fontData !== 'object') return;

    const ensureId = (
        obj: Record<string, unknown> | undefined | null
    ): void => {
        if (!obj || typeof obj !== 'object') return;
        if (!obj.id || typeof obj.id !== 'string') {
            obj.id = generateStableId();
        }
    };

    // Glyphs → drawings → shapes/anchors/guides → nodes
    const glyphs = fontData.glyphs;
    if (Array.isArray(glyphs)) {
        for (const glyph of glyphs) {
            if (!glyph || typeof glyph !== 'object') continue;
            const drawings = (glyph as Record<string, unknown>).layers;
            if (!Array.isArray(drawings)) continue;
            for (const drawing of drawings) {
                if (!drawing || typeof drawing !== 'object') continue;
                const drawingObj = drawing as Record<string, unknown>;

                // Shapes (paths and components)
                const shapes = drawingObj.shapes;
                if (Array.isArray(shapes)) {
                    for (const shape of shapes) {
                        if (!shape || typeof shape !== 'object') continue;
                        const shapeObj = shape as Record<string, unknown>;
                        // Unwrap tagged-union wrapper if present ({ Path: {...} } / { Component: {...} })
                        const inner =
                            shapeObj.Path ?? shapeObj.Component ?? shapeObj;
                        ensureId(inner as Record<string, unknown> | undefined);
                        // Nodes (only on paths)
                        const nodes = (inner as Record<string, unknown>).nodes;
                        if (Array.isArray(nodes)) {
                            for (const node of nodes) {
                                ensureId(
                                    node as Record<string, unknown> | undefined
                                );
                            }
                        }
                    }
                }

                // Anchors
                const anchors = drawingObj.anchors;
                if (Array.isArray(anchors)) {
                    for (const anchor of anchors) {
                        ensureId(anchor as Record<string, unknown> | undefined);
                    }
                }

                // Guides
                const guides = drawingObj.guides;
                if (Array.isArray(guides)) {
                    for (const guide of guides) {
                        ensureId(guide as Record<string, unknown> | undefined);
                    }
                }
            }
        }
    }

    // Stations → guides
    const stations = fontData.masters;
    if (Array.isArray(stations)) {
        for (const station of stations) {
            if (!station || typeof station !== 'object') continue;
            const guides = (station as Record<string, unknown>).guides;
            if (Array.isArray(guides)) {
                for (const guide of guides) {
                    ensureId(guide as Record<string, unknown> | undefined);
                }
            }
        }
    }
}
import {
    affineToDecomposedAffine,
    boundsFromMinMax,
    calculateGlyphPathBounds,
    calculateGlyphShapeBounds,
    clampUnitInterval,
    createIdentityAffine,
    createIdentityDecomposedAffine,
    decomposedAffineToAffine,
    flattenShapesToPaths,
    isOffCurveNodeType,
    lerpPoint,
    normalizeAffineTransform,
    transformPointWithAffine,
    type ComponentShapeResolver,
    type GlyphBounds
} from './glyph-path-geometry';
import {
    designspaceLocationsMatch,
    extendAxesForDesignspaceLocation
} from './locations';
import type { DesignspaceLocation, UserspaceLocation } from './locations';
import {
    isPlainNumericText,
    matchGlyphNamePrefix,
    parseMetricsKeyText,
    type ParsedMetricsKey
} from './metrics-key-parser';
import { Bezier } from 'bezier-js';
import { Logger } from './logger';
import { beginLoadingCursor, endLoadingCursor } from './loading-cursor';
import type {
    PatchSyncEngine,
    TransactionBufferedOperation,
    TransactionHistoryTarget
} from './patch-sync-engine';
import {
    beginStartupInteractionLock,
    endStartupInteractionLock
} from './startup-interaction-lock';
import {
    getSidebearingTransactionLabel,
    type SidebearingSide
} from './sidebearing-utils';
import { translateDrawingContentsX } from './x-translation-utils';

const console = new Logger('BabelfontModel');

type Unsafe = ReturnType<typeof JSON.parse>;

/** Options for `Font.toJSONString` and `Font.toJSONParts`. */
export type FontJSONOptions = {
    compileFacing?: boolean;
    glyphBodies?: ReadonlySet<string>;
};

/**
 * A font's `.babelfont` JSON split at its glyphs: `before`, then each glyph
 * at its place in the `glyphs` array, then `after`. `jsonPartsToChunks`
 * gives the exact text of `toJSONString`, `jsonPartsToData` its parsed value.
 */
export type BabelfontJsonParts = {
    before: string;
    glyphs: string[];
    after: string;
};

const GLYPHS_PLACEHOLDER = '\u0000babelfont-glyphs\u0000';

/** The text of `parts` in order, so that joining the chunks gives the whole JSON. */
export function jsonPartsToChunks(parts: BabelfontJsonParts): string[] {
    if (!parts.glyphs.length) {
        return [parts.before, '[]', parts.after];
    }
    // `glyphs` is a top-level key: its items sit two levels deep.
    const indent = (json: string) => json.replace(/\n/g, '\n    ');
    return [
        parts.before,
        ...parts.glyphs.map(
            (glyph, index) => (index ? ',\n    ' : '[\n    ') + indent(glyph)
        ),
        '\n  ]',
        parts.after
    ];
}

/** The parsed value of `parts`, the same as parsing the whole JSON. */
export function jsonPartsToData(
    parts: BabelfontJsonParts
): Record<string, unknown> {
    const data = JSON.parse(
        `${parts.before}${JSON.stringify(GLYPHS_PLACEHOLDER)}${parts.after}`
    ) as Record<string, unknown>;
    data.glyphs = parts.glyphs.map((glyph) => JSON.parse(glyph) as unknown);
    return data;
}
type PathData = {
    id?: string;
    nodes: Babelfont.Node[];
    closed: boolean;
    format_specific?: Record<string, Unsafe>;
};

type ComponentData = {
    id?: string;
    reference: string;
    transform: Babelfont.DecomposedAffine;
    location?: DesignspaceLocation;
    format_specific?: Record<string, Unsafe>;
};

type AnchorData = {
    id?: string;
    x: number;
    y: number;
    name?: string;
    format_specific?: Record<string, Unsafe>;
};

type GuideData = {
    id?: string;
    pos: Babelfont.Position;
    name?: string;
    color?: Babelfont.Color;
    format_specific?: Record<string, Unsafe>;
};

type MetricsKeyResolution = {
    input: string;
    value: number | null;
    error: string | null;
    referencedGlyphNames: string[];
    isLocal: boolean;
    updateScope?: 'layer' | 'font';
    affectedGlyphNames?: string[];
    /** The typed key was refused and nothing was stored. */
    rejected?: boolean;
};

type MetricsKeyDependencyEntry = {
    drawing: Drawing;
    drawingId: string;
    glyph: Glyph;
    glyphName: string;
    side: SidebearingSide;
    parsed: ParsedMetricsKey;
};

type MetricsKeyDependencyLookup = {
    keyedEntriesByGlyph: Map<string, MetricsKeyDependencyEntry[]>;
    referencedEntriesByGlyph: Map<string, MetricsKeyDependencyEntry[]>;
    automaticOffsetEntriesByGlyph: Map<string, MetricsKeyDependencyEntry[]>;
};

const GLYPHS_GLYPH_METRIC_LEFT_KEY = 'metric_left';
const GLYPHS_GLYPH_METRIC_RIGHT_KEY = 'metric_right';
const GLYPHS_LAYER_METRIC_LEFT_KEY = 'com.schriftgestalt.Glyphs.metricLeft';
const GLYPHS_LAYER_METRIC_RIGHT_KEY = 'com.schriftgestalt.Glyphs.metricRight';
const GLYPHS_COMPONENT_ALIGNMENT_KEY = 'com.schriftgestalt.Glyphs.alignment';
const GLYPHS_COMPONENT_ANCHOR_KEY = 'com.schriftgestalt.Glyphs.componentAnchor';

export type ShapeZOrderCommand = 'forward' | 'backward' | 'front' | 'back';

type FilteredBooleanFingerprintCacheEntry = {
    sourceKey: string;
    layers: Record<string, string>;
};

const filteredBooleanFingerprintCache = new Map<
    string,
    FilteredBooleanFingerprintCacheEntry
>();
const filteredBooleanFingerprintInflight = new Map<string, string>();

if (typeof window !== 'undefined') {
    window.addEventListener('fontLoaded', () => {
        filteredBooleanFingerprintCache.clear();
        filteredBooleanFingerprintInflight.clear();
    });
}

const CHAINED_BASE_ENTRY_ANCHOR = '#entry';
const CHAINED_BASE_EXIT_ANCHOR = '#exit';
const METRIC_UPDATE_EPSILON = 0.01;
let suppressModelRecordingDepth = 0;
let suppressMetricsKeyRecomputeDepth = 0;

type AutomaticCompositionAnchorPoint = {
    name: string;
    x: number;
    y: number;
};

type AutomaticCompositionSourceAnchor = {
    name: string;
    x: number;
    y: number;
};

type ComputedAnchorMap = Record<string, { x: number; y: number }>;

/**
 * Per-station vertical metrics. Access as attributes (`metrics.XHeight`).
 */
export type StationMetrics = {
    XHeight?: number;
    CapHeight?: number;
    Ascender?: number;
    Descender?: number;
    ItalicAngle?: number;
    HheaAscender?: number;
    HheaDescender?: number;
    HheaLineGap?: number;
    WinAscent?: number;
    WinDescent?: number;
    TypoAscender?: number;
    TypoDescender?: number;
    TypoLineGap?: number;
    SubscriptXSize?: number;
    SubscriptYSize?: number;
    SubscriptXOffset?: number;
    SubscriptYOffset?: number;
    SuperscriptXSize?: number;
    SuperscriptYSize?: number;
    SuperscriptXOffset?: number;
    SuperscriptYOffset?: number;
    StrikeoutSize?: number;
    StrikeoutPosition?: number;
    UnderlinePosition?: number;
    UnderlineThickness?: number;
    HheaCaretSlopeRise?: number;
    HheaCaretSlopeRun?: number;
    HheaCaretOffset?: number;
} & Record<string, number | undefined>;

/** One axis condition on a Glyphs feature-variation family (`font.axes` order). */
export type FeatureVariationAxisRule = {
    min?: number;
    max?: number;
};

/** Format-specific key whose `axisRules` make a drawing a variation drawing. */
export function parseFeatureVariationGlyphName(
    name: string | null | undefined
): { baseName: string; index: number } | null {
    if (!name) {
        return null;
    }
    const match = name.match(/^(.*)\.feaVar\.(\d+)$/);
    if (!match) {
        return null;
    }
    const index = Number(match[2]);
    if (!Number.isInteger(index) || index < 0) {
        return null;
    }
    return { baseName: match[1], index };
}

export function formatFeatureVariationGlyphName(
    baseName: string,
    index: number
): string {
    return `${baseName}.feaVar.${index}`;
}

export function hasDrawingLocation(
    drawing: { location?: Record<string, unknown> | null } | null | undefined
): boolean {
    return !!drawing?.location && Object.keys(drawing.location).length > 0;
}

export function isAssociatedFreeDrawing(
    drawing:
        | {
              station?: { type?: string } | null;
              location?: Record<string, unknown> | null;
          }
        | null
        | undefined
): boolean {
    return (
        drawing?.station?.type === 'AssociatedWithMaster' &&
        hasDrawingLocation(drawing)
    );
}

export function getDrawingStationMatchPriority(drawing: {
    station?: { type?: string } | null;
    location?: Record<string, unknown> | null;
}): number {
    if (hasDrawingLocation(drawing)) {
        return 0;
    }
    if (drawing.station?.type === 'DefaultForMaster') {
        return 1;
    }
    if (drawing.station?.type === 'AssociatedWithMaster') {
        return 2;
    }
    return 3;
}

export const FEATURE_VARIATION_ATTRIBUTES_KEY =
    'com.schriftgestalt.Glyphs.attr';

/**
 * The axis rules of a variation drawing: one of the drawings that replace
 * its glyph inside an axis range. A variation drawing is associated with a
 * station, is not a background drawing, and carries `axisRules`; with a
 * location of its own it is a free drawing of the variation. The compile
 * decides the same way (babelfont's `Layer::is_feature_variation`).
 */
export function featureVariationAxisRules(
    layer: Babelfont.Layer | null | undefined
): FeatureVariationAxisRule[] | null {
    if (!layer || layer.is_background) {
        return null;
    }
    const station = layer.master as { type?: unknown } | null | undefined;
    if (station?.type !== 'AssociatedWithMaster') {
        return null;
    }
    const attributes =
        layer.format_specific?.[FEATURE_VARIATION_ATTRIBUTES_KEY];
    const axisRules =
        attributes &&
        typeof attributes === 'object' &&
        !Array.isArray(attributes)
            ? (attributes as { axisRules?: unknown }).axisRules
            : undefined;
    return Array.isArray(axisRules)
        ? (axisRules as FeatureVariationAxisRule[])
        : null;
}

/** True for a variation drawing (see `featureVariationAxisRules`). */
export function isFeatureVariationLayer(
    layer: Babelfont.Layer | null | undefined
): boolean {
    return featureVariationAxisRules(layer) !== null;
}

type AutomaticCompositionSourceData = {
    shapes: Unsafe[] | undefined;
    width: number;
    incomingAnchors: AutomaticCompositionSourceAnchor[];
    outgoingAnchors: AutomaticCompositionSourceAnchor[];
    chainedBaseEntryAnchor: AutomaticCompositionSourceAnchor | null;
};

type AutomaticCompositionPlacement = {
    translationX: number;
    translationY: number;
    attached: boolean;
    hasAttachment: boolean;
};

type AutomaticCompositionAttachment = {
    sourceAnchor: AutomaticCompositionSourceAnchor;
    targetAnchorName: string;
    targetAnchor: AutomaticCompositionAnchorPoint;
    kind: 'mark' | 'chained-base';
};

type AutomaticCompositionLayout = {
    placements: AutomaticCompositionPlacement[];
    baseBounds: GlyphBounds | null;
    baseAdvanceWidth: number;
};

type AutomaticCompositionComponentInput = {
    reference: string | null;
    originalTransform: number[];
    overrideAnchorName?: string;
};

function parseAutomaticCompositionAffine(transformRaw: Unsafe): {
    affine: number[];
    usesArrayTransform: boolean;
} {
    const usesArrayTransform = Array.isArray(transformRaw);
    const affine = !transformRaw
        ? ([1, 0, 0, 1, 0, 0] as number[])
        : usesArrayTransform
          ? ([...transformRaw] as number[])
          : Array.from(DecomposedAffineTransform.toAffine(transformRaw));
    return { affine, usesArrayTransform };
}

function getAutomaticAnchorFamily(
    anchorName: string | undefined
): string | null {
    if (!anchorName) {
        return null;
    }

    const normalizedName = anchorName.startsWith('_')
        ? anchorName.slice(1)
        : anchorName;
    if (!normalizedName) {
        return null;
    }

    const separatorIndex = normalizedName.indexOf('_');
    return separatorIndex >= 0
        ? normalizedName.slice(0, separatorIndex)
        : normalizedName;
}

function isAutomaticAttachmentAnchor(anchorName: string | undefined): boolean {
    return Boolean(anchorName && anchorName.startsWith('_'));
}

/**
 * Unicode general categories allowed as a standalone automatic composite
 * (exactly one component, no attachment). Marks (`M*`) are excluded;
 * everything else with a known category is eligible.
 */
function isAutomaticStandaloneComponentCategory(
    generalCategory: string | undefined
): boolean {
    return (
        typeof generalCategory === 'string' &&
        generalCategory.length > 0 &&
        !generalCategory.startsWith('M')
    );
}

function isChainedBaseEntryAnchor(anchorName: string | undefined): boolean {
    return anchorName === CHAINED_BASE_ENTRY_ANCHOR;
}

function getAutomaticComponentTransform(
    component: Component
): Babelfont.DecomposedAffine {
    return component.transform || createIdentityDecomposedAffine();
}

function hasExplicitManualComponentAlignment(component: Component): boolean {
    const value =
        getModelFormatSpecific(component)?.[GLYPHS_COMPONENT_ALIGNMENT_KEY];
    return value === -1;
}

function hasExplicitAutomaticComponentAlignment(component: Component): boolean {
    const value =
        getModelFormatSpecific(component)?.[GLYPHS_COMPONENT_ALIGNMENT_KEY];
    return value === 1;
}

type AutomaticKerningGroupPairSide = 'first' | 'second';

function glyphSideToKerningGroupPairSide(
    side: 'left' | 'right'
): AutomaticKerningGroupPairSide {
    // Left side of a glyph is the second of a kerning pair (MMK_L).
    // Right side of a glyph is the first of a kerning pair (MMK_R).
    return side === 'left' ? 'second' : 'first';
}

function getKerningGroupsForPairSide(
    font: Font,
    pairSide: AutomaticKerningGroupPairSide
): Record<string, string[]> | undefined {
    return pairSide === 'first'
        ? font.first_kern_groups
        : font.second_kern_groups;
}

function setKerningGroupsForPairSide(
    font: Font,
    pairSide: AutomaticKerningGroupPairSide,
    groups: Record<string, string[]>
): void {
    if (pairSide === 'first') {
        font.first_kern_groups = groups;
    } else {
        font.second_kern_groups = groups;
    }
}

function cloneKerningGroups(
    groups: Record<string, string[]> | undefined
): Record<string, string[]> {
    const next: Record<string, string[]> = {};
    for (const [groupName, members] of Object.entries(groups || {})) {
        if (Array.isArray(members)) {
            next[groupName] = [...members];
        }
    }
    return next;
}

function findKerningGroupNameForGlyph(
    groups: Record<string, string[]> | undefined,
    glyphName: string
): string | null {
    if (!groups) {
        return null;
    }

    const memberships: string[] = [];
    for (const [groupName, members] of Object.entries(groups)) {
        if (Array.isArray(members) && members.includes(glyphName)) {
            memberships.push(groupName);
        }
    }
    memberships.sort((left, right) => left.localeCompare(right));
    return memberships[0] ?? null;
}

function withGlyphInKerningGroup(
    groups: Record<string, string[]>,
    glyphName: string,
    groupName: string
): Record<string, string[]> {
    const next: Record<string, string[]> = {};
    for (const [name, members] of Object.entries(groups)) {
        if (!Array.isArray(members)) {
            continue;
        }
        const filtered = members.filter((member) => member !== glyphName);
        if (filtered.length > 0) {
            next[name] = filtered;
        }
    }

    const members = [...(next[groupName] || [])];
    if (!members.includes(glyphName)) {
        members.push(glyphName);
        members.sort((left, right) => left.localeCompare(right));
    }
    next[groupName] = members;
    return next;
}

function kerningGroupsEqual(
    left: Record<string, string[]> | undefined,
    right: Record<string, string[]> | undefined
): boolean {
    const leftGroups = left || {};
    const rightGroups = right || {};
    const leftNames = Object.keys(leftGroups).sort();
    const rightNames = Object.keys(rightGroups).sort();
    if (leftNames.length !== rightNames.length) {
        return false;
    }

    for (let index = 0; index < leftNames.length; index++) {
        if (leftNames[index] !== rightNames[index]) {
            return false;
        }
        const groupName = leftNames[index];
        const leftMembers = [...(leftGroups[groupName] || [])]
            .sort()
            .join('\0');
        const rightMembers = [...(rightGroups[groupName] || [])]
            .sort()
            .join('\0');
        if (leftMembers !== rightMembers) {
            return false;
        }
    }

    return true;
}

function assignAutomaticCompositeKerningGroupsForSide(
    font: Font,
    pairSide: AutomaticKerningGroupPairSide,
    terminalGlyphName: string,
    compositeGlyphName: string
): boolean {
    const currentGroups = getKerningGroupsForPairSide(font, pairSide);
    let nextGroups = cloneKerningGroups(currentGroups);
    let groupName = findKerningGroupNameForGlyph(nextGroups, terminalGlyphName);
    if (!groupName) {
        groupName = terminalGlyphName;
        nextGroups = withGlyphInKerningGroup(
            nextGroups,
            terminalGlyphName,
            groupName
        );
    }
    if (compositeGlyphName !== terminalGlyphName) {
        nextGroups = withGlyphInKerningGroup(
            nextGroups,
            compositeGlyphName,
            groupName
        );
    }

    if (kerningGroupsEqual(currentGroups, nextGroups)) {
        return false;
    }

    setKerningGroupsForPairSide(font, pairSide, nextGroups);
    return true;
}

function isAutomaticSidebearingOverrideKey(value: string | undefined): boolean {
    const normalizedValue = normalizeMetricsKeyValue(value);
    return Boolean(normalizedValue && /^==?[+-]/.test(normalizedValue));
}

type SegmentPoint = {
    x: number;
    y: number;
};

type PathSegmentDescriptor = {
    segmentId: number;
    type: 'line' | 'quadratic' | 'cubic';
    points: SegmentPoint[];
    startNodeIndex: number;
    endNodeIndex: number;
    controlNodeIndices: number[];
    runStartNodeIndex: number;
    runEndNodeIndex: number;
    runControlNodeIndices: number[];
    segmentIndexInRun: number;
    wrapsAround: boolean;
};

function normalizeDrawingSignatureNodeType(nodeType: unknown): string {
    switch (nodeType) {
        case 'Move':
            // Open-path endpoints can round-trip as either Move or Line
            // while remaining structurally equivalent for interpolation and
            // linked-drawing compatibility purposes.
            return 'Line';
        case 'Line':
        case 'OffCurve':
        case 'Curve':
        case 'QCurve':
            return nodeType;
        default:
            return String(nodeType || 'Unknown');
    }
}

/**
 * Compute the structural fingerprint of a raw drawing JSON object.
 * Shared by `Drawing.prototype.fingerprint` and `PatchSyncEngine` so both
 * agree on open-path `'Move'`/`'Line'` equivalence and subtraction flags.
 */
export function computeDrawingFingerprintFromJson(
    drawingJson: unknown
): string | null {
    if (!drawingJson || typeof drawingJson !== 'object') {
        return null;
    }

    const record = drawingJson as Record<string, unknown>;
    const shapes = Array.isArray(record.shapes) ? record.shapes : [];
    const anchors = Array.isArray(record.anchors) ? record.anchors : [];

    const componentSignatures: string[] = [];
    const pathSignatures: string[] = [];

    for (const shape of shapes) {
        if (!shape || typeof shape !== 'object') {
            continue;
        }
        const shapeRec = shape as Record<string, unknown>;
        const wrappedComponent =
            'Component' in shapeRec &&
            shapeRec.Component &&
            typeof shapeRec.Component === 'object'
                ? (shapeRec.Component as Record<string, unknown>)
                : null;
        if (wrappedComponent || 'reference' in shapeRec) {
            const ref = wrappedComponent
                ? wrappedComponent.reference
                : shapeRec.reference;
            componentSignatures.push(`C:${String(ref || '')}`);
            continue;
        }
        const pathShape =
            'Path' in shapeRec &&
            shapeRec.Path &&
            typeof shapeRec.Path === 'object'
                ? (shapeRec.Path as Record<string, unknown>)
                : Array.isArray(shapeRec.nodes)
                  ? shapeRec
                  : null;
        if (pathShape) {
            const nodes = Array.isArray(pathShape.nodes) ? pathShape.nodes : [];
            const nodeTypes = nodes.map((node: unknown) =>
                normalizeDrawingSignatureNodeType(
                    (node as Record<string, unknown> | null)?.nodetype
                )
            );
            const closedFlag = pathShape.closed === false ? '0' : '1';
            const booleanSuffix = pathHasSubtractionFlag(
                pathShape.format_specific as Record<string, Unsafe> | undefined
            )
                ? ':subtraction'
                : '';
            pathSignatures.push(
                `P:${closedFlag}:${nodeTypes.length}:${nodeTypes.join(',')}${booleanSuffix}`
            );
        }
    }

    const anchorSignatures = anchors
        .map(
            (anchor: unknown) =>
                `A:${String((anchor as Record<string, unknown> | null)?.name || '')}`
        )
        .sort((a: string, b: string) => a.localeCompare(b));

    return [
        `components[${componentSignatures.join('|')}]`,
        `paths[${pathSignatures.join('|')}]`,
        `anchors[${anchorSignatures.join('|')}]`
    ].join(';');
}

export function withSuppressedModelRecording<T>(fn: () => T): T {
    suppressModelRecordingDepth++;
    try {
        return fn();
    } finally {
        suppressModelRecordingDepth--;
    }
}

export function withSuppressedMetricsKeyRecompute<T>(fn: () => T): T {
    suppressMetricsKeyRecomputeDepth++;
    try {
        return fn();
    } finally {
        suppressMetricsKeyRecomputeDepth--;
    }
}

export type InterpolationRustDrawingTarget = RustBatchDrawingTarget;
export type InterpolationRustBatchMetadata = RustBatchMetadata;

function scanRawGlyphForReferenceHits(
    rawGlyph: Record<string, unknown>,
    matchesMetricsKey: (key: string | undefined) => boolean,
    matchesComponentRef: (ref: string) => boolean,
    stopOnAnyLayerHit = false
): {
    glyphLeftHit: boolean;
    glyphRightHit: boolean;
    drawingMetricsKeyHit: boolean;
    componentRefHit: boolean;
} {
    const glyphFs = rawGlyph.format_specific as
        Record<string, unknown> | undefined;
    const glyphLeftHit = matchesMetricsKey(
        normalizeMetricsKeyValue(
            glyphFs?.[GLYPHS_GLYPH_METRIC_LEFT_KEY] as string | undefined
        )
    );
    const glyphRightHit = matchesMetricsKey(
        normalizeMetricsKeyValue(
            glyphFs?.[GLYPHS_GLYPH_METRIC_RIGHT_KEY] as string | undefined
        )
    );
    let drawingMetricsKeyHit = false;
    let componentRefHit = false;
    const rawLayers = Array.isArray(rawGlyph.layers) ? rawGlyph.layers : [];
    for (let l = 0; l < rawLayers.length; l++) {
        const rawLayer = rawLayers[l];
        if (!rawLayer || typeof rawLayer !== 'object') {
            continue;
        }
        if (!drawingMetricsKeyHit) {
            const layerFs = rawLayer.format_specific as
                Record<string, unknown> | undefined;
            const leftLocal = localMetricsKeyStorageToPublic(
                layerFs?.[GLYPHS_LAYER_METRIC_LEFT_KEY] as string | undefined
            );
            const rightLocal = localMetricsKeyStorageToPublic(
                layerFs?.[GLYPHS_LAYER_METRIC_RIGHT_KEY] as string | undefined
            );
            if (matchesMetricsKey(leftLocal) || matchesMetricsKey(rightLocal)) {
                drawingMetricsKeyHit = true;
            }
        }
        if (
            !componentRefHit &&
            !(stopOnAnyLayerHit && drawingMetricsKeyHit) &&
            Array.isArray(rawLayer.shapes)
        ) {
            for (let s = 0; s < rawLayer.shapes.length; s++) {
                const rawShape = rawLayer.shapes[s];
                if (!rawShape || typeof rawShape !== 'object') {
                    continue;
                }
                const ref = rawShape.reference ?? rawShape.Component?.reference;
                if (typeof ref === 'string' && matchesComponentRef(ref)) {
                    componentRefHit = true;
                    break;
                }
            }
        }
        if (
            stopOnAnyLayerHit
                ? drawingMetricsKeyHit || componentRefHit
                : drawingMetricsKeyHit && componentRefHit
        ) {
            break;
        }
    }
    return {
        glyphLeftHit,
        glyphRightHit,
        drawingMetricsKeyHit,
        componentRefHit
    };
}

/**
 * A new axis plus copies of existing stations along it, committed as one
 * batch. Positions are designspace values on the new axis.
 */
export type AxisStationCopyPlan = {
    /** Full next axes list, including the new axis. */
    axes: Babelfont.Axis[];
    /** Full next stations list: existing stations with the new tag, then the copies. */
    masters: Babelfont.Master[];
    /** Full next instances list, when instances change. */
    instances?: Babelfont.Instance[];
    axisTag: string;
    /** Where the existing stations sit on the new axis. */
    existingValue: number;
    copies: Array<{
        sourceMasterId: string;
        newMasterId: string;
        value: number;
    }>;
    copyIntermediateLayers: boolean;
};

type AddStationInterpolationLocation = {
    glyphName: string;
    designLocation: DesignspaceLocation;
};

type AddStationOptions = {
    location?: DesignspaceLocation;
    metricTemplateStationId?: string;
};

function getCurrentWindowFontModel(): Font | null {
    if (typeof window === 'undefined') {
        return null;
    }

    const currentFontModel = (window as Unsafe).currentFontModel;
    return currentFontModel instanceof Font ? currentFontModel : null;
}

function cloneSegmentPoint(point: SegmentPoint): SegmentPoint {
    return { x: point.x, y: point.y };
}

const CLONE_FALLBACK = Symbol('cloneFallback');

function clonePlainJsonFast(
    value: unknown,
    active: Set<object>,
    key = '',
    allowToJson = true
): unknown {
    if (
        value === null ||
        value === undefined ||
        typeof value === 'boolean' ||
        typeof value === 'string'
    ) {
        return value;
    }
    if (typeof value === 'number') {
        return Number.isFinite(value) ? value : null;
    }
    if (typeof value === 'function' || typeof value === 'symbol') {
        return undefined;
    }
    if (typeof value !== 'object') {
        // bigint or other non-JSON primitive: let caller fall back.
        return CLONE_FALLBACK;
    }
    if (active.has(value)) {
        return CLONE_FALLBACK;
    }
    if (
        allowToJson &&
        typeof (value as { toJSON?: unknown }).toJSON === 'function'
    ) {
        active.add(value);
        let serialized: unknown;
        try {
            serialized = (value as { toJSON: (k: string) => unknown }).toJSON(
                key
            );
        } catch {
            active.delete(value);
            return CLONE_FALLBACK;
        }
        const cloned =
            serialized === value
                ? CLONE_FALLBACK
                : clonePlainJsonFast(serialized, active, key, false);
        active.delete(value);
        return cloned;
    }
    if (Array.isArray(value)) {
        active.add(value);
        const len = value.length;
        const out = new Array<unknown>(len);
        for (let i = 0; i < len; i += 1) {
            const item = clonePlainJsonFast(value[i], active, String(i));
            if (item === CLONE_FALLBACK) {
                active.delete(value);
                return CLONE_FALLBACK;
            }
            out[i] = item === undefined ? null : item;
        }
        active.delete(value);
        return out;
    }
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) {
        return CLONE_FALLBACK;
    }
    active.add(value);
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record);
    const out: Record<string, unknown> = {};
    for (let i = 0; i < keys.length; i += 1) {
        const propKey = keys[i];
        const cloned = clonePlainJsonFast(record[propKey], active, propKey);
        if (cloned === CLONE_FALLBACK) {
            active.delete(value);
            return CLONE_FALLBACK;
        }
        if (cloned !== undefined) {
            out[propKey] = cloned;
        }
    }
    active.delete(value);
    return out;
}

export function cloneJsonValue<T>(value: T): T {
    if (
        value === null ||
        value === undefined ||
        typeof value === 'boolean' ||
        typeof value === 'string'
    ) {
        return value;
    }
    if (typeof value === 'number') {
        return (Number.isFinite(value) ? value : null) as T;
    }
    const fast = clonePlainJsonFast(value, new Set<object>());
    if (fast !== CLONE_FALLBACK && fast !== undefined) {
        return fast as T;
    }
    return JSON.parse(JSON.stringify(value)) as T;
}

function cloneNodeData<T extends Babelfont.Node>(
    node: T,
    overrides: Partial<T> = {}
): T {
    return {
        ...node,
        ...overrides
    };
}

export function isDeepEqual(a: unknown, b: unknown): boolean {
    if (a === b) return true;
    if (typeof a !== typeof b) return false;
    if (a === null || b === null) return false;
    if (typeof a !== 'object') return false;

    if (Array.isArray(a)) {
        if (!Array.isArray(b) || a.length !== b.length) {
            return false;
        }
        for (let i = 0; i < a.length; i++) {
            if (!isDeepEqual(a[i], b[i])) return false;
        }
        return true;
    }

    if (Array.isArray(b)) return false;

    const aObj = a as Record<string, unknown>;
    const bObj = b as Record<string, unknown>;
    const aKeys = Object.keys(aObj);
    const bKeys = Object.keys(bObj);
    if (aKeys.length !== bKeys.length) return false;
    for (let i = 0; i < aKeys.length; i++) {
        const key = aKeys[i];
        if (
            !Object.prototype.hasOwnProperty.call(bObj, key) ||
            !isDeepEqual(aObj[key], bObj[key])
        ) {
            return false;
        }
    }
    return true;
}

function areNodeArraysEqual(
    left: readonly Babelfont.Node[],
    right: readonly Babelfont.Node[]
): boolean {
    if (left.length !== right.length) {
        return false;
    }
    for (let i = 0; i < left.length; i++) {
        const a = left[i];
        const b = right[i];
        if (
            a.x !== b.x ||
            a.y !== b.y ||
            a.nodetype !== b.nodetype ||
            Boolean(a.smooth) !== Boolean(b.smooth) ||
            a.id !== b.id
        ) {
            return false;
        }
        if (
            a.format_specific !== b.format_specific &&
            !isDeepEqual(a.format_specific, b.format_specific)
        ) {
            return false;
        }
    }
    return true;
}

function flattenedPathToStoredShape(path: Babelfont.Path): Babelfont.Path {
    const nodes = (path.nodes || []).map((node: Unsafe) => {
        const nodetype = (node.nodetype ||
            node.type ||
            'Line') as Babelfont.NodeType;
        const stored: Babelfont.Node = {
            id: generateStableId(),
            x: Number(node.x),
            y: Number(node.y),
            nodetype
        };
        if (node.smooth !== undefined) {
            stored.smooth = !!node.smooth;
        }
        return stored;
    });
    return {
        id: generateStableId(),
        nodes,
        closed: path.closed !== false
    };
}

function midpoint(left: SegmentPoint, right: SegmentPoint): SegmentPoint {
    return {
        x: (left.x + right.x) / 2,
        y: (left.y + right.y) / 2
    };
}

function subtractPoints(left: SegmentPoint, right: SegmentPoint): SegmentPoint {
    return {
        x: left.x - right.x,
        y: left.y - right.y
    };
}

function scalePoint(point: SegmentPoint, scalar: number): SegmentPoint {
    return {
        x: point.x * scalar,
        y: point.y * scalar
    };
}

function addPoints(left: SegmentPoint, right: SegmentPoint): SegmentPoint {
    return {
        x: left.x + right.x,
        y: left.y + right.y
    };
}

function pointLengthSquared(point: SegmentPoint): number {
    return point.x * point.x + point.y * point.y;
}

function dotPoints(left: SegmentPoint, right: SegmentPoint): number {
    return left.x * right.x + left.y * right.y;
}

function crossPoints(left: SegmentPoint, right: SegmentPoint): number {
    return left.x * right.y - left.y * right.x;
}

function pointDistanceSquared(left: SegmentPoint, right: SegmentPoint): number {
    return pointLengthSquared(subtractPoints(left, right));
}

function normalizePoint(
    point: SegmentPoint,
    fallback: SegmentPoint
): SegmentPoint {
    const pointLength = Math.hypot(point.x, point.y);
    if (pointLength > 0.000001) {
        return {
            x: point.x / pointLength,
            y: point.y / pointLength
        };
    }

    const fallbackLength = Math.hypot(fallback.x, fallback.y);
    if (fallbackLength > 0.000001) {
        return {
            x: fallback.x / fallbackLength,
            y: fallback.y / fallbackLength
        };
    }

    return { x: 1, y: 0 };
}

function getNodePoint(node: Unsafe): SegmentPoint {
    return { x: node.x, y: node.y };
}

function splitSegmentPoints(
    points: SegmentPoint[],
    t: number
): [SegmentPoint[], SegmentPoint[]] {
    const normalizedT = clampUnitInterval(t);

    if (points.length === 2) {
        const splitPoint = lerpPoint(points[0], points[1], normalizedT);
        return [
            [cloneSegmentPoint(points[0]), splitPoint],
            [splitPoint, cloneSegmentPoint(points[1])]
        ];
    }

    const split = new Bezier(points).split(normalizedT);
    return [
        split.left.points.map(({ x, y }: SegmentPoint) => ({ x, y })),
        split.right.points.map(({ x, y }: SegmentPoint) => ({ x, y }))
    ];
}

function buildPathSegmentDescriptors(pathData: {
    nodes: Unsafe[];
    closed?: boolean;
}): PathSegmentDescriptor[] {
    const segments: PathSegmentDescriptor[] = [];

    if (!pathData.nodes || pathData.nodes.length < 2) {
        return segments;
    }

    const nodes = pathData.nodes;
    const closed = pathData.closed !== false;

    const getNodeType = (node: Unsafe): string => {
        return (node.type || node.nodetype || '').toString().toLowerCase();
    };

    const isOffCurve = (node: Unsafe): boolean => {
        const type = getNodeType(node);
        return type === 'o' || type === 'offcurve';
    };

    const isOnCurve = (node: Unsafe): boolean => !isOffCurve(node);

    let startIdx = 0;
    if (closed) {
        for (let i = 0; i < nodes.length; i++) {
            if (isOnCurve(nodes[i])) {
                startIdx = i;
                break;
            }
        }
    }

    let i = startIdx;
    let processedCount = 0;
    const maxNodes = closed ? nodes.length : nodes.length - 1;
    let segmentId = 0;

    while (processedCount < maxNodes) {
        const currentIdx = i % nodes.length;
        const current = nodes[currentIdx];

        if (!isOnCurve(current)) {
            i++;
            processedCount++;
            continue;
        }

        const offcurveNodeIndices: number[] = [];
        let j = currentIdx + 1;
        let offcurveCount = 0;
        let endNodeIndex: number | null = null;

        while (offcurveCount < nodes.length) {
            if (j >= nodes.length && !closed) {
                break;
            }

            const candidateIndex =
                ((j % nodes.length) + nodes.length) % nodes.length;
            const candidate = nodes[candidateIndex];

            if (isOffCurve(candidate)) {
                offcurveNodeIndices.push(candidateIndex);
                j++;
                offcurveCount++;
                continue;
            }

            endNodeIndex = candidateIndex;
            break;
        }

        if (endNodeIndex === null) {
            break;
        }

        const startPoint = getNodePoint(current);
        const endPoint = getNodePoint(nodes[endNodeIndex]);
        const controlPoints = offcurveNodeIndices.map((index) =>
            getNodePoint(nodes[index])
        );
        const endType = getNodeType(nodes[endNodeIndex]);
        const wrapsAround = closed && endNodeIndex <= currentIdx;

        if (controlPoints.length === 0) {
            segments.push({
                segmentId: segmentId++,
                type: 'line',
                points: [startPoint, endPoint],
                startNodeIndex: currentIdx,
                endNodeIndex,
                controlNodeIndices: [],
                runStartNodeIndex: currentIdx,
                runEndNodeIndex: endNodeIndex,
                runControlNodeIndices: [],
                segmentIndexInRun: 0,
                wrapsAround
            });
        } else if (endType === 'curve' && controlPoints.length === 2) {
            segments.push({
                segmentId: segmentId++,
                type: 'cubic',
                points: [startPoint, ...controlPoints, endPoint],
                startNodeIndex: currentIdx,
                endNodeIndex,
                controlNodeIndices: [...offcurveNodeIndices],
                runStartNodeIndex: currentIdx,
                runEndNodeIndex: endNodeIndex,
                runControlNodeIndices: [...offcurveNodeIndices],
                segmentIndexInRun: 0,
                wrapsAround
            });
        } else {
            let segmentStartPoint = startPoint;
            const runEndPoints = controlPoints.map((controlPoint, index) =>
                index === controlPoints.length - 1
                    ? endPoint
                    : midpoint(controlPoint, controlPoints[index + 1])
            );

            for (
                let controlIndex = 0;
                controlIndex < controlPoints.length;
                controlIndex++
            ) {
                const segmentEndPoint = runEndPoints[controlIndex];
                segments.push({
                    segmentId: segmentId++,
                    type: 'quadratic',
                    points: [
                        cloneSegmentPoint(segmentStartPoint),
                        cloneSegmentPoint(controlPoints[controlIndex]),
                        cloneSegmentPoint(segmentEndPoint)
                    ],
                    startNodeIndex: currentIdx,
                    endNodeIndex,
                    controlNodeIndices: [offcurveNodeIndices[controlIndex]],
                    runStartNodeIndex: currentIdx,
                    runEndNodeIndex: endNodeIndex,
                    runControlNodeIndices: [...offcurveNodeIndices],
                    segmentIndexInRun: controlIndex,
                    wrapsAround
                });
                segmentStartPoint = segmentEndPoint;
            }
        }

        i += 1 + offcurveCount;
        processedCount += 1 + offcurveCount;

        if (processedCount > nodes.length * 2) {
            break;
        }
    }

    return segments;
}

function replaceSegmentRunInNodeArray(
    nodes: Babelfont.Node[],
    descriptor: PathSegmentDescriptor,
    replacementNodes: Babelfont.Node[],
    insertedNodeOffset: number,
    closed: boolean
): { nodes: Babelfont.Node[]; insertedNodeIndex: number } {
    const clonedNodes = nodes.map((node) => cloneNodeData(node));

    if (closed && descriptor.wrapsAround) {
        const rotatedNodes = [
            ...clonedNodes.slice(descriptor.runStartNodeIndex),
            ...clonedNodes.slice(0, descriptor.runStartNodeIndex)
        ];
        const rotatedRunEndIndex =
            clonedNodes.length -
            descriptor.runStartNodeIndex +
            descriptor.runEndNodeIndex;
        const nextNodes = [
            rotatedNodes[0],
            ...replacementNodes,
            ...rotatedNodes.slice(rotatedRunEndIndex + 1)
        ];
        const restoredStartIndex = replacementNodes.length;
        const restoredNodes = [
            ...nextNodes.slice(restoredStartIndex),
            ...nextNodes.slice(0, restoredStartIndex)
        ];
        const insertedNodeIndex =
            (((1 + insertedNodeOffset - restoredStartIndex) %
                restoredNodes.length) +
                restoredNodes.length) %
            restoredNodes.length;

        return {
            nodes: normalizePathNodeArray(restoredNodes, true),
            insertedNodeIndex
        };
    }

    const nextNodes = [
        ...clonedNodes.slice(0, descriptor.runStartNodeIndex + 1),
        ...replacementNodes,
        ...clonedNodes.slice(descriptor.runEndNodeIndex + 1)
    ];

    return {
        nodes: closed ? normalizePathNodeArray(nextNodes, true) : nextNodes,
        insertedNodeIndex: descriptor.runStartNodeIndex + 1 + insertedNodeOffset
    };
}

function buildInsertedSegmentNodeArray(
    nodes: Babelfont.Node[],
    descriptor: PathSegmentDescriptor,
    t: number,
    closed: boolean
): { nodes: Babelfont.Node[]; insertedNodeIndex: number } {
    const normalizedT = clampUnitInterval(t);

    if (descriptor.type === 'line') {
        const splitPoint = lerpPoint(
            descriptor.points[0],
            descriptor.points[1],
            normalizedT
        );
        const replacementNodes = [
            {
                x: splitPoint.x,
                y: splitPoint.y,
                nodetype: 'Line' as Babelfont.NodeType
            },
            cloneNodeData(nodes[descriptor.runEndNodeIndex])
        ];

        return replaceSegmentRunInNodeArray(
            nodes,
            descriptor,
            replacementNodes,
            0,
            closed
        );
    }

    if (descriptor.type === 'cubic') {
        const [leftPoints, rightPoints] = splitSegmentPoints(
            descriptor.points,
            normalizedT
        );
        const replacementNodes = [
            {
                x: leftPoints[1].x,
                y: leftPoints[1].y,
                nodetype: 'OffCurve' as Babelfont.NodeType
            },
            {
                x: leftPoints[2].x,
                y: leftPoints[2].y,
                nodetype: 'OffCurve' as Babelfont.NodeType
            },
            {
                x: leftPoints[3].x,
                y: leftPoints[3].y,
                nodetype: 'Curve' as Babelfont.NodeType,
                smooth: true
            },
            {
                x: rightPoints[1].x,
                y: rightPoints[1].y,
                nodetype: 'OffCurve' as Babelfont.NodeType
            },
            {
                x: rightPoints[2].x,
                y: rightPoints[2].y,
                nodetype: 'OffCurve' as Babelfont.NodeType
            },
            cloneNodeData(nodes[descriptor.runEndNodeIndex], {
                x: rightPoints[3].x,
                y: rightPoints[3].y,
                nodetype: 'Curve' as Babelfont.NodeType
            })
        ];

        return replaceSegmentRunInNodeArray(
            nodes,
            descriptor,
            replacementNodes,
            2,
            closed
        );
    }

    const explicitRunNodes = expandQuadraticRunToExplicitNodes(
        nodes,
        descriptor
    );

    const targetPairIndex = descriptor.segmentIndexInRun * 2;
    const [leftPoints, rightPoints] = splitSegmentPoints(
        descriptor.points,
        normalizedT
    );
    const explicitEndNode = explicitRunNodes[targetPairIndex + 1];

    explicitRunNodes.splice(
        targetPairIndex,
        2,
        {
            x: leftPoints[1].x,
            y: leftPoints[1].y,
            nodetype: 'OffCurve' as Babelfont.NodeType
        },
        {
            x: leftPoints[2].x,
            y: leftPoints[2].y,
            nodetype: 'QCurve' as Babelfont.NodeType,
            smooth: true
        },
        {
            x: rightPoints[1].x,
            y: rightPoints[1].y,
            nodetype: 'OffCurve' as Babelfont.NodeType
        },
        cloneNodeData(explicitEndNode, {
            x: rightPoints[2].x,
            y: rightPoints[2].y,
            nodetype: 'QCurve' as Babelfont.NodeType
        })
    );

    return replaceSegmentRunInNodeArray(
        nodes,
        descriptor,
        explicitRunNodes,
        targetPairIndex + 1,
        closed
    );
}

function expandQuadraticRunToExplicitNodes(
    nodes: Babelfont.Node[],
    descriptor: PathSegmentDescriptor
): Babelfont.Node[] {
    const runControlPoints = descriptor.runControlNodeIndices.map((index) =>
        getNodePoint(nodes[index])
    );
    const explicitRunEndPoints = runControlPoints.map((controlPoint, index) =>
        index === runControlPoints.length - 1
            ? getNodePoint(nodes[descriptor.runEndNodeIndex])
            : midpoint(controlPoint, runControlPoints[index + 1])
    );

    const explicitRunNodes: Babelfont.Node[] = [];
    for (let index = 0; index < runControlPoints.length; index++) {
        explicitRunNodes.push({
            x: runControlPoints[index].x,
            y: runControlPoints[index].y,
            nodetype: 'OffCurve' as Babelfont.NodeType
        });
        explicitRunNodes.push(
            index === runControlPoints.length - 1
                ? cloneNodeData(nodes[descriptor.runEndNodeIndex], {
                      x: explicitRunEndPoints[index].x,
                      y: explicitRunEndPoints[index].y,
                      nodetype: 'QCurve' as Babelfont.NodeType
                  })
                : {
                      x: explicitRunEndPoints[index].x,
                      y: explicitRunEndPoints[index].y,
                      nodetype: 'QCurve' as Babelfont.NodeType,
                      smooth: true
                  }
        );
    }
    return explicitRunNodes;
}

function buildLineCollapsedSegmentNodeArray(
    nodes: Babelfont.Node[],
    descriptor: PathSegmentDescriptor,
    closed: boolean
): Babelfont.Node[] {
    const clonedNodes = nodes.map((node) => cloneNodeData(node));

    if (descriptor.type === 'cubic') {
        return replaceSegmentRunInNodeArray(
            clonedNodes,
            descriptor,
            [
                cloneNodeData(clonedNodes[descriptor.runEndNodeIndex], {
                    x: descriptor.points[3].x,
                    y: descriptor.points[3].y,
                    nodetype: 'Line' as Babelfont.NodeType,
                    smooth: false
                })
            ],
            0,
            closed
        ).nodes;
    }

    const explicitRunNodes = expandQuadraticRunToExplicitNodes(
        clonedNodes,
        descriptor
    );

    const targetPairIndex = descriptor.segmentIndexInRun * 2;
    const segmentEndNode = explicitRunNodes[targetPairIndex + 1];

    explicitRunNodes.splice(
        targetPairIndex,
        2,
        cloneNodeData(segmentEndNode, {
            x: descriptor.points[2].x,
            y: descriptor.points[2].y,
            nodetype: 'Line' as Babelfont.NodeType,
            smooth: false
        })
    );

    return replaceSegmentRunInNodeArray(
        clonedNodes,
        descriptor,
        explicitRunNodes,
        0,
        closed
    ).nodes;
}

function buildLineCurvedSegmentNodeArray(
    nodes: Babelfont.Node[],
    descriptor: PathSegmentDescriptor,
    closed: boolean
): Babelfont.Node[] | null {
    if (descriptor.type !== 'line') {
        return null;
    }

    const clonedNodes = nodes.map((node) => cloneNodeData(node));
    clonedNodes[descriptor.runStartNodeIndex] = cloneNodeData(
        clonedNodes[descriptor.runStartNodeIndex],
        {
            smooth: false
        }
    );

    const firstHandle = lerpPoint(
        descriptor.points[0],
        descriptor.points[1],
        1 / 3
    );
    const secondHandle = lerpPoint(
        descriptor.points[0],
        descriptor.points[1],
        2 / 3
    );

    return replaceSegmentRunInNodeArray(
        clonedNodes,
        descriptor,
        [
            {
                x: firstHandle.x,
                y: firstHandle.y,
                nodetype: 'OffCurve' as Babelfont.NodeType
            },
            {
                x: secondHandle.x,
                y: secondHandle.y,
                nodetype: 'OffCurve' as Babelfont.NodeType
            },
            cloneNodeData(clonedNodes[descriptor.runEndNodeIndex], {
                x: descriptor.points[1].x,
                y: descriptor.points[1].y,
                nodetype: 'Curve' as Babelfont.NodeType,
                smooth: false
            })
        ],
        2,
        closed
    ).nodes;
}

function intersectLines(
    originA: SegmentPoint,
    targetA: SegmentPoint,
    originB: SegmentPoint,
    targetB: SegmentPoint
): SegmentPoint | null {
    const directionA = subtractPoints(targetA, originA);
    const directionB = subtractPoints(targetB, originB);
    const denominator = crossPoints(directionA, directionB);

    if (Math.abs(denominator) < 0.000001) {
        return null;
    }

    const delta = subtractPoints(originB, originA);
    const ratio = crossPoints(delta, directionB) / denominator;

    return addPoints(originA, scalePoint(directionA, ratio));
}

function computeCollinearRatio(
    start: SegmentPoint,
    end: SegmentPoint,
    point: SegmentPoint
): number | null {
    const direction = subtractPoints(end, start);
    const lengthSquared = pointLengthSquared(direction);
    if (lengthSquared < 0.000001) {
        return null;
    }

    return dotPoints(subtractPoints(point, start), direction) / lengthSquared;
}

function pointsAreClose(
    left: SegmentPoint,
    right: SegmentPoint,
    epsilon = 0.0001
): boolean {
    return pointDistanceSquared(left, right) <= epsilon * epsilon;
}

function curveHasInteriorInflection(points: SegmentPoint[]): boolean {
    const inflections = new Bezier(points).inflections();
    return inflections.some((t) => t > 0.000001 && t < 0.999999);
}

function sanitizeMergedCubicWithFixedDirections(
    start: SegmentPoint,
    end: SegmentPoint,
    startDirection: SegmentPoint,
    endDirection: SegmentPoint,
    startHandleLength: number,
    endHandleLength: number
): SegmentPoint[] {
    const minimumHandleLength = 0.0001;
    const baseStartHandleLength = Math.max(
        startHandleLength,
        minimumHandleLength
    );
    const baseEndHandleLength = Math.max(endHandleLength, minimumHandleLength);
    const scales = [1, 0.9, 0.75, 0.6, 0.45, 0.3, 0.2, 0.1, 0.05, 0.01];
    let bestCandidate: SegmentPoint[] | null = null;
    let bestScore = -Infinity;

    for (const startScale of scales) {
        for (const endScale of scales) {
            const nextStartHandleLength = Math.max(
                baseStartHandleLength * startScale,
                minimumHandleLength
            );
            const nextEndHandleLength = Math.max(
                baseEndHandleLength * endScale,
                minimumHandleLength
            );
            const candidate = [
                start,
                addPoints(
                    start,
                    scalePoint(startDirection, nextStartHandleLength)
                ),
                addPoints(end, scalePoint(endDirection, nextEndHandleLength)),
                end
            ];

            const startHandle = candidate[1];
            const endHandle = candidate[2];
            const hasBadEndpointCollision =
                pointsAreClose(startHandle, end) ||
                pointsAreClose(endHandle, start);

            if (
                !hasBadEndpointCollision &&
                !curveHasInteriorInflection(candidate)
            ) {
                const score = nextStartHandleLength + nextEndHandleLength;
                if (score > bestScore) {
                    bestCandidate = candidate;
                    bestScore = score;
                }
            }
        }
    }

    if (bestCandidate) {
        return bestCandidate;
    }

    return [
        start,
        addPoints(start, scalePoint(startDirection, minimumHandleLength)),
        addPoints(end, scalePoint(endDirection, minimumHandleLength)),
        end
    ];
}

function tryInvertCubicSplit(
    leftPoints: SegmentPoint[],
    rightPoints: SegmentPoint[]
): { points: SegmentPoint[]; t: number } | null {
    const start = leftPoints[0];
    const leftHandle = leftPoints[1];
    const leftBridge = leftPoints[2];
    const rightBridge = rightPoints[1];
    const rightHandle = rightPoints[2];
    const end = rightPoints[3];

    const midpointHandle = intersectLines(
        leftHandle,
        leftBridge,
        rightHandle,
        rightBridge
    );
    if (!midpointHandle) {
        return null;
    }

    const tCandidates = [
        computeCollinearRatio(leftHandle, midpointHandle, leftBridge),
        computeCollinearRatio(midpointHandle, rightHandle, rightBridge)
    ].filter(
        (value): value is number => value !== null && Number.isFinite(value)
    );

    if (!tCandidates.length) {
        return null;
    }

    const t = clampUnitInterval(
        tCandidates.reduce((sum, value) => sum + value, 0) / tCandidates.length
    );
    if (t <= 0.000001 || t >= 0.999999) {
        return null;
    }

    const originalControl1 = addPoints(
        start,
        scalePoint(subtractPoints(leftHandle, start), 1 / t)
    );
    const originalControl2 = addPoints(
        end,
        scalePoint(subtractPoints(rightHandle, end), 1 / (1 - t))
    );
    const mergedPoints = [start, originalControl1, originalControl2, end];
    const [reconstructedLeft, reconstructedRight] = splitSegmentPoints(
        mergedPoints,
        t
    );

    const reconstructionMatches =
        reconstructedLeft.length === leftPoints.length &&
        reconstructedRight.length === rightPoints.length &&
        reconstructedLeft.every((point, index) =>
            pointsAreClose(point, leftPoints[index], 0.05)
        ) &&
        reconstructedRight.every((point, index) =>
            pointsAreClose(point, rightPoints[index], 0.05)
        );

    if (!reconstructionMatches) {
        return null;
    }

    return { points: mergedPoints, t };
}

function evaluateCubicBezier(points: SegmentPoint[], t: number): SegmentPoint {
    const [p0, p1, p2, p3] = points;
    const u = 1 - t;
    const u2 = u * u;
    const u3 = u2 * u;
    const t2 = t * t;
    const t3 = t2 * t;

    return {
        x: u3 * p0.x + 3 * u2 * t * p1.x + 3 * u * t2 * p2.x + t3 * p3.x,
        y: u3 * p0.y + 3 * u2 * t * p1.y + 3 * u * t2 * p2.y + t3 * p3.y
    };
}

/** Default join tolerance matching babelfont Path.delete_keeping_shape. */
const DELETE_KEEPING_SHAPE_TOLERANCE = 1000;

const JOIN_BEZ_GAUSS_4: Array<[number, number]> = [
    [0.6521451548625461, -0.3399810435848563],
    [0.6521451548625461, 0.3399810435848563],
    [0.34785484513745385, -0.8611363115940526],
    [0.34785484513745385, 0.8611363115940526]
];

function joinBezBernstein(t: number): [number, number, number, number] {
    const mt = 1 - t;
    return [mt * mt * mt, 3 * t * mt * mt, 3 * t * t * mt, t * t * t];
}

const JOIN_BEZ_M = (() => {
    let m11 = 0;
    let m22 = 0;
    let m12 = 0;
    for (const [weight, x] of JOIN_BEZ_GAUSS_4) {
        const t = 0.5 * (x + 1);
        const w = 0.5 * weight;
        const b = joinBezBernstein(t);
        m11 += w * b[1] * b[1];
        m22 += w * b[2] * b[2];
        m12 += w * b[1] * b[2];
    }
    return { m11, m22, m12 };
})();

function cubicArclen(points: SegmentPoint[]): number {
    let length = 0;
    let previous = evaluateCubicBezier(points, 0);
    for (let index = 1; index <= 16; index++) {
        const point = evaluateCubicBezier(points, index / 16);
        length += Math.hypot(point.x - previous.x, point.y - previous.y);
        previous = point;
    }
    return length;
}

function evalJoinedCubics(
    leftPoints: SegmentPoint[],
    rightPoints: SegmentPoint[],
    r: number,
    t: number
): SegmentPoint {
    if (t < r) {
        return evaluateCubicBezier(leftPoints, t / r);
    }
    return evaluateCubicBezier(rightPoints, (t - r) / (1 - r));
}

function recommendedJoinTolerance(
    leftPoints: SegmentPoint[],
    rightPoints: SegmentPoint[]
): number {
    const lenA = Math.max(1e-6, cubicArclen(leftPoints));
    const lenB = Math.max(1e-6, cubicArclen(rightPoints));
    const total = lenA + lenB;
    const uneven = Math.abs(lenA / total - 0.5);
    let tolerance = Math.max(64, 0.2 * total);
    if (uneven > 0.12) {
        tolerance = Math.max(tolerance, 128);
    }
    if (uneven > 0.25) {
        tolerance = Math.max(tolerance, 256);
    }
    return Math.min(tolerance, 4000);
}

function joinBezFit(
    leftPoints: SegmentPoint[],
    rightPoints: SegmentPoint[]
): SegmentPoint[] {
    const start = leftPoints[0];
    const end = rightPoints[3];
    const d1 = subtractPoints(leftPoints[1], start);
    const d2 = subtractPoints(end, rightPoints[2]);
    const lenA = cubicArclen(leftPoints);
    const lenB = cubicArclen(rightPoints);
    const r = Math.min(1 - 1e-3, Math.max(1e-3, lenA / (lenA + lenB)));
    let r1x = 0;
    let r1y = 0;
    let r2x = 0;
    let r2y = 0;

    for (const [weight, x] of JOIN_BEZ_GAUSS_4) {
        const t = 0.5 * (x + 1);
        const w = 0.5 * weight;
        const bt = joinBezBernstein(t);
        const sample = evalJoinedCubics(leftPoints, rightPoints, r, t);
        const fixedX = (bt[0] + bt[1]) * start.x + (bt[2] + bt[3]) * end.x;
        const fixedY = (bt[0] + bt[1]) * start.y + (bt[2] + bt[3]) * end.y;
        const residX = sample.x - fixedX;
        const residY = sample.y - fixedY;
        r1x += w * bt[1] * residX;
        r1y += w * bt[1] * residY;
        r2x += w * bt[2] * residX;
        r2y += w * bt[2] * residY;
    }

    const mat11 = (d1.x * d1.x + d1.y * d1.y) * JOIN_BEZ_M.m11;
    const mat22 = (d2.x * d2.x + d2.y * d2.y) * JOIN_BEZ_M.m22;
    const mat12 = -(d1.x * d2.x + d1.y * d2.y) * JOIN_BEZ_M.m12;
    const rhs1 = d1.x * r1x + d1.y * r1y;
    const rhs2 = -(d2.x * r2x + d2.y * r2y);
    const det = mat11 * mat22 - mat12 * mat12;
    let t1 = 0;
    let t2 = 0;
    if (Math.abs(det) > 1e-12) {
        t1 = (rhs1 * mat22 - mat12 * rhs2) / det;
        t2 = (mat11 * rhs2 - mat12 * rhs1) / det;
    }

    return [
        start,
        { x: start.x + t1 * d1.x, y: start.y + t1 * d1.y },
        { x: end.x - t2 * d2.x, y: end.y - t2 * d2.y },
        end
    ];
}

function joinBezMaxError(
    leftPoints: SegmentPoint[],
    rightPoints: SegmentPoint[],
    fitted: SegmentPoint[]
): number {
    const lenA = cubicArclen(leftPoints);
    const lenB = cubicArclen(rightPoints);
    const r = Math.min(1 - 1e-3, Math.max(1e-3, lenA / (lenA + lenB)));
    let maxErr = 0;
    for (let i = 0; i <= 64; i++) {
        const t = i / 64;
        const sample = evalJoinedCubics(leftPoints, rightPoints, r, t);
        const fittedPoint = evaluateCubicBezier(fitted, t);
        maxErr = Math.max(
            maxErr,
            Math.hypot(sample.x - fittedPoint.x, sample.y - fittedPoint.y)
        );
    }
    return maxErr;
}

function joinBez(
    leftPoints: SegmentPoint[],
    rightPoints: SegmentPoint[],
    tolerance: number
): SegmentPoint[] | null {
    const fitted = joinBezFit(leftPoints, rightPoints);
    if (joinBezMaxError(leftPoints, rightPoints, fitted) < tolerance) {
        return fitted;
    }
    return null;
}

function fitCubicCurveToConnectedCubicsFallback(
    leftPoints: SegmentPoint[],
    rightPoints: SegmentPoint[]
): SegmentPoint[] {
    const start = leftPoints[0];
    const end = rightPoints[3];
    const fallbackDirection = subtractPoints(end, start);
    const startDirection = normalizePoint(
        subtractPoints(leftPoints[1], start),
        fallbackDirection
    );
    const endDirection = normalizePoint(
        subtractPoints(rightPoints[2], end),
        scalePoint(fallbackDirection, -1)
    );

    const numSamples = 24;
    let a00 = 0;
    let a01 = 0;
    let a11 = 0;
    let b0 = 0;
    let b1 = 0;

    for (let index = 1; index < numSamples; index++) {
        const t = index / numSamples;
        const targetPoint =
            t <= 0.5
                ? evaluateCubicBezier(leftPoints, t * 2)
                : evaluateCubicBezier(rightPoints, (t - 0.5) * 2);
        const oneMinusT = 1 - t;
        const basis1 = 3 * oneMinusT * oneMinusT * t;
        const basis2 = 3 * oneMinusT * t * t;
        const startWeight = oneMinusT * oneMinusT * (1 + 2 * t);
        const endWeight = t * t * (3 - 2 * t);
        const basePoint = {
            x: startWeight * start.x + endWeight * end.x,
            y: startWeight * start.y + endWeight * end.y
        };
        const residual = subtractPoints(targetPoint, basePoint);
        const startContribution = scalePoint(startDirection, basis1);
        const endContribution = scalePoint(endDirection, basis2);

        a00 += pointLengthSquared(startContribution);
        a01 +=
            startContribution.x * endContribution.x +
            startContribution.y * endContribution.y;
        a11 += pointLengthSquared(endContribution);
        b0 +=
            startContribution.x * residual.x + startContribution.y * residual.y;
        b1 += endContribution.x * residual.x + endContribution.y * residual.y;
    }

    const chordLength = Math.hypot(end.x - start.x, end.y - start.y);
    const fallbackLength = chordLength / 3;
    const determinant = a00 * a11 - a01 * a01;
    let startHandleLength = fallbackLength;
    let endHandleLength = fallbackLength;

    if (Math.abs(determinant) > 0.000001) {
        startHandleLength = (b0 * a11 - b1 * a01) / determinant;
        endHandleLength = (a00 * b1 - a01 * b0) / determinant;
    }

    startHandleLength = Math.max(0, startHandleLength);
    endHandleLength = Math.max(0, endHandleLength);

    if (startHandleLength === 0 && a11 > 0.000001) {
        endHandleLength = Math.max(0, b1 / a11);
    }
    if (endHandleLength === 0 && a00 > 0.000001) {
        startHandleLength = Math.max(0, b0 / a00);
    }

    return sanitizeMergedCubicWithFixedDirections(
        start,
        end,
        startDirection,
        endDirection,
        startHandleLength,
        endHandleLength
    );
}

function fitCubicCurveToConnectedCubics(
    leftPoints: SegmentPoint[],
    rightPoints: SegmentPoint[]
): SegmentPoint[] {
    const exactInverse = tryInvertCubicSplit(leftPoints, rightPoints);
    if (exactInverse) {
        return exactInverse.points;
    }

    const joinTolerance = Math.max(
        DELETE_KEEPING_SHAPE_TOLERANCE,
        recommendedJoinTolerance(leftPoints, rightPoints)
    );
    const joined = joinBez(leftPoints, rightPoints, joinTolerance);
    if (joined) {
        return joined;
    }

    return fitCubicCurveToConnectedCubicsFallback(leftPoints, rightPoints);
}

function fitQuadraticCurveToConnectedQuadratics(
    leftPoints: SegmentPoint[],
    rightPoints: SegmentPoint[]
): SegmentPoint[] {
    const start = leftPoints[0];
    const end = rightPoints[2];
    const numSamples = 8;
    const samples: SegmentPoint[] = [];

    for (let index = 0; index <= numSamples; index++) {
        const t = index / numSamples;
        if (t < 0.5) {
            samples.push(evaluateQuadraticBezier(leftPoints, t * 2));
        } else {
            samples.push(evaluateQuadraticBezier(rightPoints, (t - 0.5) * 2));
        }
    }

    return [start, samples[Math.floor(samples.length / 2)], end];
}

function evaluateQuadraticBezier(
    points: SegmentPoint[],
    t: number
): SegmentPoint {
    const [p0, p1, p2] = points;
    const u = 1 - t;
    const u2 = u * u;
    const t2 = t * t;

    return {
        x: u2 * p0.x + 2 * u * t * p1.x + t2 * p2.x,
        y: u2 * p0.y + 2 * u * t * p1.y + t2 * p2.y
    };
}

/**
 * Build node array for merging two segments when a node is deleted.
 * Handles all combinations: line-line, line-curve, curve-line, curve-curve
 */
function buildMergedSegmentNodeArray(
    nodes: Babelfont.Node[],
    leftDescriptor: PathSegmentDescriptor | null,
    rightDescriptor: PathSegmentDescriptor | null,
    deletedNodeIndex: number,
    closed: boolean
): Babelfont.Node[] | null {
    const clonedNodes = nodes.map((node) => cloneNodeData(node));

    // Case 1: No left segment (deleting first node in open path)
    if (!leftDescriptor) {
        if (!rightDescriptor) return null;
        // Just remove the node, the right segment becomes the start
        if (!closed && deletedNodeIndex === 0) {
            // Convert first on-curve node to Move
            const nextOnCurveIndex = findNextOnCurveNodeIndex(
                nodes,
                deletedNodeIndex
            );
            if (nextOnCurveIndex !== null) {
                clonedNodes[nextOnCurveIndex].nodetype =
                    'Move' as Babelfont.NodeType;
            }
        }
        return [
            ...clonedNodes.slice(0, deletedNodeIndex),
            ...clonedNodes.slice(deletedNodeIndex + 1)
        ];
    }

    // Case 2: No right segment (deleting last node in open path)
    if (!rightDescriptor) {
        // Just remove the node
        return [
            ...clonedNodes.slice(0, deletedNodeIndex),
            ...clonedNodes.slice(deletedNodeIndex + 1)
        ];
    }

    // Determine segment types
    const leftIsCurve =
        leftDescriptor.type === 'cubic' || leftDescriptor.type === 'quadratic';
    const rightIsCurve =
        rightDescriptor.type === 'cubic' ||
        rightDescriptor.type === 'quadratic';

    // Case 3: Line-Line -> Simple line
    if (!leftIsCurve && !rightIsCurve) {
        // Remove the deleted node and any off-curve nodes associated with it
        // The left segment end becomes the right segment end
        const leftStartIdx = leftDescriptor.runStartNodeIndex;
        const rightEndIdx = rightDescriptor.runEndNodeIndex;

        return [
            ...clonedNodes.slice(0, deletedNodeIndex),
            ...clonedNodes.slice(deletedNodeIndex + 1)
        ];
    }

    // Case 4: Line-Curve -> Convert to curve (keep right side's control points)
    if (!leftIsCurve && rightIsCurve) {
        const leftStartIdx = leftDescriptor.runStartNodeIndex;
        const rightEndIdx = rightDescriptor.runEndNodeIndex;
        const rightStartIdx = rightDescriptor.runStartNodeIndex;
        const isCubic = rightDescriptor.type === 'cubic';

        // Keep the right side's control points and end node
        // The right side's nodes are from rightStartIdx+1 to rightEndIdx (inclusive)
        const newNodes: Babelfont.Node[] = [];

        // Add control points from the right side
        for (let i = rightStartIdx + 1; i <= rightEndIdx; i++) {
            const node = clonedNodes[i];
            if (i === rightEndIdx) {
                // End point - convert to Curve/QCurve
                newNodes.push(
                    cloneNodeData(node, {
                        nodetype: (isCubic
                            ? 'Curve'
                            : 'QCurve') as Babelfont.NodeType,
                        smooth: node.smooth
                    })
                );
            } else {
                // Control point
                newNodes.push(
                    cloneNodeData(node, {
                        nodetype: 'OffCurve' as Babelfont.NodeType
                    })
                );
            }
        }

        return [
            ...clonedNodes.slice(0, leftStartIdx + 1),
            ...newNodes,
            ...clonedNodes.slice(rightEndIdx + 1)
        ];
    }

    // Case 5: Curve-Line -> Convert to curve (keep left side's control points)
    if (leftIsCurve && !rightIsCurve) {
        const leftStartIdx = leftDescriptor.runStartNodeIndex;
        const rightEndIdx = rightDescriptor.runEndNodeIndex;
        const leftEndIdx = leftDescriptor.endNodeIndex;
        const rightEndNode = clonedNodes[rightEndIdx];
        const isCubic = leftDescriptor.type === 'cubic';

        // Keep the left side's control points
        // The left side's control points are from leftStartIdx+1 to leftEndIdx-1
        const newNodes: Babelfont.Node[] = [];

        // Add control points from the left side
        for (let i = leftStartIdx + 1; i < leftEndIdx; i++) {
            const node = clonedNodes[i];
            newNodes.push(
                cloneNodeData(node, {
                    nodetype: 'OffCurve' as Babelfont.NodeType
                })
            );
        }

        // Add the end point as a Curve/QCurve
        newNodes.push(
            cloneNodeData(rightEndNode, {
                nodetype: (isCubic ? 'Curve' : 'QCurve') as Babelfont.NodeType,
                smooth: rightEndNode.smooth
            })
        );

        return [
            ...clonedNodes.slice(0, leftStartIdx + 1),
            ...newNodes,
            ...clonedNodes.slice(rightEndIdx + 1)
        ];
    }

    // Case 6: Curve-Curve -> Merge curves
    const mergedPoints =
        leftDescriptor.type === 'cubic' && rightDescriptor.type === 'cubic'
            ? fitCubicCurveToConnectedCubics(
                  leftDescriptor.points,
                  rightDescriptor.points
              )
            : fitQuadraticCurveToConnectedQuadratics(
                  leftDescriptor.points,
                  rightDescriptor.points
              );

    const newNodes: Babelfont.Node[] = [];
    const isCubic = leftDescriptor.type === 'cubic';

    for (let i = 1; i < mergedPoints.length; i++) {
        const point = mergedPoints[i];
        if (i === mergedPoints.length - 1) {
            // End point
            const endNodeIndex = rightDescriptor.endNodeIndex;
            newNodes.push(
                cloneNodeData(clonedNodes[endNodeIndex], {
                    x: point.x,
                    y: point.y,
                    nodetype: (isCubic
                        ? 'Curve'
                        : 'QCurve') as Babelfont.NodeType,
                    smooth: clonedNodes[endNodeIndex].smooth
                })
            );
        } else {
            // Control point
            newNodes.push({
                x: point.x,
                y: point.y,
                nodetype: 'OffCurve' as Babelfont.NodeType
            });
        }
    }

    const leftStartIdx = leftDescriptor.runStartNodeIndex;
    const rightEndIdx = rightDescriptor.runEndNodeIndex;

    return [
        ...clonedNodes.slice(0, leftStartIdx + 1),
        ...newNodes,
        ...clonedNodes.slice(rightEndIdx + 1)
    ];
}

/**
 * Find the index of the next on-curve node after the given index.
 */
function findNextOnCurveNodeIndex(
    nodes: Babelfont.Node[],
    startIndex: number
): number | null {
    for (let i = startIndex + 1; i < nodes.length; i++) {
        const type = (nodes[i].nodetype || '').toString().toLowerCase();
        if (type !== 'offcurve' && type !== 'o') {
            return i;
        }
    }
    return null;
}

const ONE_SIDED_SMOOTH_MAX_ANGLE_ERROR_RADIANS = (6 * Math.PI) / 180;

/**
 * Return the outgoing tangent direction at an on-curve node for a segment.
 */
function getOutgoingSegmentDirectionAtNode(
    descriptor: PathSegmentDescriptor | null,
    nodeIndex: number
): SegmentPoint | null {
    if (!descriptor || descriptor.points.length < 2) {
        return null;
    }

    if (descriptor.endNodeIndex === nodeIndex) {
        const endPoint = descriptor.points[descriptor.points.length - 1];
        const previousPoint = descriptor.points[descriptor.points.length - 2];
        return subtractPoints(endPoint, previousPoint);
    }

    if (descriptor.startNodeIndex === nodeIndex) {
        return subtractPoints(descriptor.points[1], descriptor.points[0]);
    }

    return null;
}

/**
 * Check whether two tangent directions are aligned within the one-sided smooth tolerance.
 */
function directionsMatchWithinSmoothAngleTolerance(
    left: SegmentPoint | null,
    right: SegmentPoint | null
): boolean {
    if (!left || !right) {
        return false;
    }

    const leftLengthSquared = pointLengthSquared(left);
    const rightLengthSquared = pointLengthSquared(right);
    if (leftLengthSquared <= 0.000001 || rightLengthSquared <= 0.000001) {
        return false;
    }

    const cosine =
        dotPoints(left, right) /
        Math.sqrt(leftLengthSquared * rightLengthSquared);
    const clampedCosine = Math.max(-1, Math.min(1, cosine));
    return Math.acos(clampedCosine) <= ONE_SIDED_SMOOTH_MAX_ANGLE_ERROR_RADIANS;
}

function canNodeRemainSmooth(
    nodes: Babelfont.Node[],
    nodeIndex: number,
    closed: boolean
): boolean {
    const targetNode = nodes[nodeIndex];
    if (
        !targetNode ||
        isOffCurveNodeType(targetNode.nodetype) ||
        targetNode.nodetype === 'Move'
    ) {
        return false;
    }

    const descriptors = buildPathSegmentDescriptors({ nodes, closed });
    const { leftDescriptor, rightDescriptor } = getAdjacentPathDescriptors(
        descriptors,
        nodeIndex
    );

    if (
        isCurveSegmentDescriptor(leftDescriptor) &&
        isCurveSegmentDescriptor(rightDescriptor)
    ) {
        return true;
    }

    if (!leftDescriptor || !rightDescriptor) {
        return false;
    }

    if (
        isCurveSegmentDescriptor(leftDescriptor) ===
        isCurveSegmentDescriptor(rightDescriptor)
    ) {
        return false;
    }

    return directionsMatchWithinSmoothAngleTolerance(
        getOutgoingSegmentDirectionAtNode(leftDescriptor, nodeIndex),
        getOutgoingSegmentDirectionAtNode(rightDescriptor, nodeIndex)
    );
}

function expectedOnCurveNodeType(offCurveCount: number): Babelfont.NodeType {
    return (
        offCurveCount === 0 ? 'Line' : offCurveCount === 2 ? 'Curve' : 'QCurve'
    ) as Babelfont.NodeType;
}

function normalizePathNodeArray<T extends Babelfont.Node>(
    nodes: T[],
    closed: boolean
): T[] {
    const normalizedNodes = nodes.map((node) => cloneNodeData(node));

    if (!closed) {
        const firstOnCurveIndex = normalizedNodes.findIndex(
            (node) => !isOffCurveNodeType(node.nodetype)
        );
        if (firstOnCurveIndex === -1) {
            return [];
        }
        if (firstOnCurveIndex > 0) {
            normalizedNodes.splice(0, firstOnCurveIndex);
        }
        if (
            normalizedNodes.length &&
            !isOffCurveNodeType(normalizedNodes[0].nodetype) &&
            normalizedNodes[0].nodetype !== 'Move'
        ) {
            normalizedNodes[0] = cloneNodeData(normalizedNodes[0], {
                nodetype: 'Move' as Babelfont.NodeType
            } as Partial<T>);
        }

        let lastOnCurveIndex = -1;
        for (let index = normalizedNodes.length - 1; index >= 0; index--) {
            if (!isOffCurveNodeType(normalizedNodes[index].nodetype)) {
                lastOnCurveIndex = index;
                break;
            }
        }
        if (
            lastOnCurveIndex !== -1 &&
            lastOnCurveIndex < normalizedNodes.length - 1
        ) {
            normalizedNodes.splice(lastOnCurveIndex + 1);
        }
    }

    const nodeCount = normalizedNodes.length;
    for (let index = closed ? 0 : 1; index < nodeCount; index++) {
        const node = normalizedNodes[index];
        if (!node || isOffCurveNodeType(node.nodetype)) {
            continue;
        }

        let offCurveCount = 0;
        let previousIndex = closed
            ? (((index - 1) % nodeCount) + nodeCount) % nodeCount
            : index - 1;
        while (
            (closed ? offCurveCount < nodeCount : previousIndex >= 0) &&
            isOffCurveNodeType(normalizedNodes[previousIndex].nodetype)
        ) {
            offCurveCount++;
            previousIndex = closed
                ? (((previousIndex - 1) % nodeCount) + nodeCount) % nodeCount
                : previousIndex - 1;
        }

        const expectedNodeType = expectedOnCurveNodeType(offCurveCount);
        if (node.nodetype !== expectedNodeType) {
            normalizedNodes[index] = cloneNodeData(node, {
                nodetype: expectedNodeType
            } as Partial<T>);
        }
    }

    if (!closed) {
        if (normalizedNodes.length) {
            normalizedNodes[0] = cloneNodeData(normalizedNodes[0], {
                smooth: false
            } as Partial<T>);
        }
        if (normalizedNodes.length > 1) {
            normalizedNodes[normalizedNodes.length - 1] = cloneNodeData(
                normalizedNodes[normalizedNodes.length - 1],
                { smooth: false } as Partial<T>
            );
        }
    }

    for (let index = 0; index < normalizedNodes.length; index++) {
        const node = normalizedNodes[index];
        if (
            node?.smooth &&
            !canNodeRemainSmooth(normalizedNodes, index, closed)
        ) {
            normalizedNodes[index] = cloneNodeData(node, {
                smooth: false
            } as Partial<T>);
        }
    }

    return normalizedNodes;
}

function promoteNodeToSmoothWhenEligible<T extends Babelfont.Node>(
    nodes: T[],
    nodeIndex: number,
    closed: boolean
): T[] {
    if (nodeIndex < 0 || nodeIndex >= nodes.length) {
        return nodes;
    }

    const node = nodes[nodeIndex];
    if (
        !node ||
        isOffCurveNodeType(node.nodetype) ||
        node.nodetype === 'Move' ||
        !canNodeRemainSmooth(nodes as Babelfont.Node[], nodeIndex, closed)
    ) {
        return nodes;
    }

    if (node.smooth) {
        return nodes;
    }

    const nextNodes = nodes.slice();
    nextNodes[nodeIndex] = cloneNodeData(node, {
        smooth: true
    } as Partial<T>);
    return nextNodes;
}

function reverseOpenPathNodeArray<T extends Babelfont.Node>(nodes: T[]): T[] {
    const descriptors = buildPathSegmentDescriptors({
        nodes: nodes as Babelfont.Node[],
        closed: false
    });
    if (!descriptors.length) {
        return normalizePathNodeArray(
            nodes.map((node) => cloneNodeData(node)) as T[],
            false
        );
    }

    const reverseControlNodes = (descriptor: PathSegmentDescriptor) =>
        descriptor.controlNodeIndices
            .slice()
            .reverse()
            .map((controlNodeIndex) =>
                cloneNodeData(nodes[controlNodeIndex], {
                    nodetype: 'OffCurve' as Babelfont.NodeType
                } as Partial<T>)
            );

    const orderedDescriptors = descriptors.slice().reverse();
    const firstDescriptor = orderedDescriptors[0];
    const reversedNodes: Babelfont.Node[] = [
        cloneNodeData(nodes[firstDescriptor.endNodeIndex], {
            nodetype: 'Move' as Babelfont.NodeType,
            smooth: false
        } as Partial<T>)
    ];

    for (const descriptor of orderedDescriptors) {
        reversedNodes.push(...reverseControlNodes(descriptor));
        reversedNodes.push(cloneNodeData(nodes[descriptor.startNodeIndex]));
    }

    const normalizedNodes = normalizePathNodeArray(reversedNodes as T[], false);
    if (normalizedNodes.length) {
        normalizedNodes[0] = cloneNodeData(normalizedNodes[0], {
            nodetype: 'Move' as Babelfont.NodeType,
            smooth: false
        } as Partial<T>);
    }
    return normalizedNodes;
}

function splitOpenPathNodeArray<T extends Babelfont.Node>(
    nodes: T[],
    nodeIndex: number
): { firstNodes: T[]; secondNodes: T[] } | null {
    if (nodeIndex <= 0 || nodeIndex >= nodes.length - 1) {
        return null;
    }

    const targetNode = nodes[nodeIndex];
    if (!targetNode || isOffCurveNodeType(targetNode.nodetype)) {
        return null;
    }

    const firstNodes = nodes.slice(0, nodeIndex + 1).map((node) => {
        if (node === targetNode) {
            return cloneNodeData(node, { smooth: false } as Partial<T>) as T;
        }
        return cloneNodeData(node) as T;
    });
    const secondNodes = [
        cloneNodeData(targetNode, {
            nodetype: 'Move' as Babelfont.NodeType,
            smooth: false
        } as Partial<T>) as T,
        ...nodes.slice(nodeIndex + 1).map((node) => cloneNodeData(node) as T)
    ];

    const normalizedFirstNodes = normalizePathNodeArray(firstNodes, false);
    const normalizedSecondNodes = normalizePathNodeArray(secondNodes, false);
    if (normalizedFirstNodes.length < 2 || normalizedSecondNodes.length < 2) {
        return null;
    }

    normalizedFirstNodes[normalizedFirstNodes.length - 1] = cloneNodeData(
        normalizedFirstNodes[normalizedFirstNodes.length - 1],
        {
            smooth: false
        } as Partial<T>
    );
    normalizedSecondNodes[0] = cloneNodeData(normalizedSecondNodes[0], {
        nodetype: 'Move' as Babelfont.NodeType,
        smooth: false
    } as Partial<T>);

    return {
        firstNodes: normalizedFirstNodes,
        secondNodes: normalizedSecondNodes
    };
}

function connectOpenPathNodeArrays<T extends Babelfont.Node>(
    sourceNodes: T[],
    sourceEdge: 'start' | 'end',
    targetNodes: T[],
    targetEdge: 'start' | 'end'
): { nodes: T[]; boundaryNodeIndex: number } | null {
    if (!sourceNodes.length || !targetNodes.length) {
        return null;
    }

    const orientedSourceNodes =
        sourceEdge === 'end'
            ? normalizePathNodeArray(
                  sourceNodes.map((node) => cloneNodeData(node)) as T[],
                  false
              )
            : reverseOpenPathNodeArray(sourceNodes);
    const orientedTargetNodes =
        targetEdge === 'start'
            ? normalizePathNodeArray(
                  targetNodes.map((node) => cloneNodeData(node)) as T[],
                  false
              )
            : reverseOpenPathNodeArray(targetNodes);

    if (!orientedSourceNodes.length || !orientedTargetNodes.length) {
        return null;
    }

    const sourceEndpoint = orientedSourceNodes[orientedSourceNodes.length - 1];
    const targetEndpoint = orientedTargetNodes[0];
    const boundaryNodeIndex = orientedSourceNodes.length - 1;
    const mergedNodes = [
        ...orientedSourceNodes.slice(0, -1),
        cloneNodeData(sourceEndpoint, {
            x: targetEndpoint.x,
            y: targetEndpoint.y,
            smooth: false
        } as Partial<T>) as T,
        ...orientedTargetNodes.slice(1).map((node) => cloneNodeData(node) as T)
    ];

    const normalizedNodes = normalizePathNodeArray(mergedNodes, false);
    if (
        !normalizedNodes.length ||
        boundaryNodeIndex >= normalizedNodes.length
    ) {
        return null;
    }

    normalizedNodes[boundaryNodeIndex] = cloneNodeData(
        normalizedNodes[boundaryNodeIndex],
        {
            smooth: false
        } as Partial<T>
    );

    const smoothedNodes = promoteNodeToSmoothWhenEligible(
        normalizedNodes,
        boundaryNodeIndex,
        false
    );

    return {
        nodes: smoothedNodes,
        boundaryNodeIndex
    };
}

function deleteNodeFromNodeArray<T extends Babelfont.Node>(
    nodes: T[],
    nodeIndex: number,
    closed: boolean
): T[] | null {
    if (nodeIndex < 0 || nodeIndex >= nodes.length) {
        return null;
    }

    const targetNode = nodes[nodeIndex];
    const isOffCurve = isOffCurveNodeType(targetNode.nodetype);

    if (isOffCurve) {
        const descriptors = buildPathSegmentDescriptors({
            nodes: nodes as Babelfont.Node[],
            closed
        });
        const containingDescriptor = descriptors.find((descriptor) =>
            descriptor.controlNodeIndices.includes(nodeIndex)
        );

        if (!containingDescriptor) {
            const nextNodes = nodes.map((node) => cloneNodeData(node));
            nextNodes.splice(nodeIndex, 1);
            return normalizePathNodeArray(nextNodes, closed);
        }

        return normalizePathNodeArray(
            buildLineCollapsedSegmentNodeArray(
                nodes as Babelfont.Node[],
                containingDescriptor,
                closed
            ) as T[],
            closed
        );
    }

    const descriptors = buildPathSegmentDescriptors({
        nodes: nodes as Babelfont.Node[],
        closed
    });
    const leftDescriptor = descriptors.find(
        (d) => d.endNodeIndex === nodeIndex
    );
    const rightDescriptor = descriptors.find(
        (d) => d.startNodeIndex === nodeIndex
    );
    const mergedNodes = buildMergedSegmentNodeArray(
        nodes as Babelfont.Node[],
        leftDescriptor || null,
        rightDescriptor || null,
        nodeIndex,
        closed
    ) as T[] | null;

    if (!mergedNodes) {
        return null;
    }

    const normalizedMergedNodes = normalizePathNodeArray(mergedNodes, closed);
    if (!closed && normalizedMergedNodes?.length && nodeIndex > 0) {
        const originalStartNode = nodes[0];
        const normalizedStartNode = normalizedMergedNodes[0];
        if (
            originalStartNode &&
            originalStartNode.nodetype !== 'Move' &&
            originalStartNode.nodetype !== 'Line' &&
            normalizedStartNode &&
            normalizedStartNode.x === originalStartNode.x &&
            normalizedStartNode.y === originalStartNode.y
        ) {
            normalizedMergedNodes[0] = cloneNodeData(normalizedStartNode, {
                nodetype: originalStartNode.nodetype,
                smooth: Boolean(originalStartNode.smooth)
            } as Partial<T>);
        }

        const originalEndNode = nodes[nodes.length - 1];
        const normalizedEndNode =
            normalizedMergedNodes[normalizedMergedNodes.length - 1];
        if (
            originalEndNode &&
            !isOffCurveNodeType(originalEndNode.nodetype) &&
            originalEndNode.nodetype !== 'Line' &&
            normalizedEndNode &&
            normalizedEndNode.x === originalEndNode.x &&
            normalizedEndNode.y === originalEndNode.y
        ) {
            normalizedMergedNodes[normalizedMergedNodes.length - 1] =
                cloneNodeData(normalizedEndNode, {
                    nodetype: originalEndNode.nodetype,
                    smooth: Boolean(originalEndNode.smooth)
                } as Partial<T>);
        }
    }

    return normalizedMergedNodes;
}

function getAdjacentPathDescriptors(
    descriptors: PathSegmentDescriptor[],
    nodeIndex: number
): {
    leftDescriptor: PathSegmentDescriptor | null;
    rightDescriptor: PathSegmentDescriptor | null;
} {
    return {
        leftDescriptor:
            descriptors.find(
                (descriptor) => descriptor.endNodeIndex === nodeIndex
            ) || null,
        rightDescriptor:
            descriptors.find(
                (descriptor) => descriptor.startNodeIndex === nodeIndex
            ) || null
    };
}

function isCurveSegmentDescriptor(
    descriptor: PathSegmentDescriptor | null
): descriptor is PathSegmentDescriptor {
    return Boolean(
        descriptor &&
        (descriptor.type === 'cubic' || descriptor.type === 'quadratic')
    );
}

function pointsMatchWithinTolerance(
    left: SegmentPoint,
    right: SegmentPoint,
    tolerance = 0.000001
): boolean {
    return (
        Math.abs(left.x - right.x) <= tolerance &&
        Math.abs(left.y - right.y) <= tolerance
    );
}

function findMergedSegmentDescriptorAfterNodeDeletion(
    mergedDescriptors: PathSegmentDescriptor[],
    leftDescriptor: PathSegmentDescriptor,
    rightDescriptor: PathSegmentDescriptor
): PathSegmentDescriptor | null {
    const expectedStart = leftDescriptor.points[0];
    const expectedEnd =
        rightDescriptor.points[rightDescriptor.points.length - 1];

    return (
        mergedDescriptors.find((descriptor) => {
            const startPoint = descriptor.points[0];
            const endPoint = descriptor.points[descriptor.points.length - 1];
            return (
                pointsMatchWithinTolerance(startPoint, expectedStart) &&
                pointsMatchWithinTolerance(endPoint, expectedEnd)
            );
        }) || null
    );
}

function projectPointOntoLineSegment(
    point: SegmentPoint,
    start: SegmentPoint,
    end: SegmentPoint
): number {
    const deltaX = end.x - start.x;
    const deltaY = end.y - start.y;
    const lengthSquared = deltaX * deltaX + deltaY * deltaY;

    if (!lengthSquared) {
        return 0;
    }

    return clampUnitInterval(
        ((point.x - start.x) * deltaX + (point.y - start.y) * deltaY) /
            lengthSquared
    );
}

function prepareSmoothPointSlideMutation(
    nodes: Babelfont.Node[],
    nodeIndex: number,
    closed: boolean
): {
    mergedNodes: Babelfont.Node[];
    mergedDescriptor: PathSegmentDescriptor;
} | null {
    if (nodeIndex < 0 || nodeIndex >= nodes.length) {
        return null;
    }

    const targetNode = nodes[nodeIndex];
    if (
        !targetNode ||
        isOffCurveNodeType(targetNode.nodetype) ||
        targetNode.nodetype === 'Move' ||
        !targetNode.smooth
    ) {
        return null;
    }

    const descriptors = buildPathSegmentDescriptors({ nodes, closed });
    const { leftDescriptor, rightDescriptor } = getAdjacentPathDescriptors(
        descriptors,
        nodeIndex
    );

    if (
        !isCurveSegmentDescriptor(leftDescriptor) ||
        !isCurveSegmentDescriptor(rightDescriptor)
    ) {
        return null;
    }

    const mergedNodes = deleteNodeFromNodeArray(nodes, nodeIndex, closed);
    if (!mergedNodes) {
        return null;
    }

    const mergedDescriptors = buildPathSegmentDescriptors({
        nodes: mergedNodes,
        closed
    });
    const mergedDescriptor = findMergedSegmentDescriptorAfterNodeDeletion(
        mergedDescriptors,
        leftDescriptor,
        rightDescriptor
    );

    if (!mergedDescriptor) {
        return null;
    }

    return {
        mergedNodes,
        mergedDescriptor
    };
}

function buildSmoothPointSlideMutationAtT(
    nodes: Babelfont.Node[],
    nodeIndex: number,
    t: number,
    closed: boolean
): { nodes: Babelfont.Node[]; insertedNodeIndex: number; t: number } | null {
    const prepared = prepareSmoothPointSlideMutation(nodes, nodeIndex, closed);
    if (!prepared) {
        return null;
    }

    const normalizedT = clampUnitInterval(t);

    const mutation = buildInsertedSegmentNodeArray(
        prepared.mergedNodes,
        prepared.mergedDescriptor,
        normalizedT,
        closed
    );

    return {
        ...mutation,
        t: normalizedT
    };
}

function buildSmoothPointSlideMutation(
    nodes: Babelfont.Node[],
    nodeIndex: number,
    targetPoint: SegmentPoint,
    closed: boolean
): { nodes: Babelfont.Node[]; insertedNodeIndex: number; t: number } | null {
    const prepared = prepareSmoothPointSlideMutation(nodes, nodeIndex, closed);
    if (!prepared) {
        return null;
    }

    const t =
        prepared.mergedDescriptor.points.length === 2
            ? projectPointOntoLineSegment(
                  targetPoint,
                  prepared.mergedDescriptor.points[0],
                  prepared.mergedDescriptor.points[1]
              )
            : clampUnitInterval(
                  new Bezier(prepared.mergedDescriptor.points).project(
                      targetPoint
                  ).t ?? 0
              );

    return buildSmoothPointSlideMutationAtT(nodes, nodeIndex, t, closed);
}

function stripBatchDeleteTracking(nodes: BatchTrackedNode[]): Babelfont.Node[] {
    return nodes.map((node) => {
        const { __batchDeleteOrigins, ...strippedNode } = node;
        return strippedNode;
    });
}

function findFontForModelObject(
    modelObj: ModelBase | null | undefined
): Font | null {
    let current: unknown = modelObj;
    while (current) {
        if (current instanceof Font) {
            return current;
        }

        if (!(current instanceof ModelBase)) {
            return null;
        }

        current = current.parent();
    }

    return null;
}

type SelectableDrawingObject = Node | Anchor | Component | Guide;

type OutlineEditorSelectionPoint = {
    contourIndex: number;
    nodeIndex: number;
};

type OutlineEditorGuideHandle = {
    scope: 'station' | 'drawing';
    index: number;
};

type BatchTrackedNode = Babelfont.Node & {
    __batchDeleteOrigins?: number[];
};

type OutlineEditorSelectionController = {
    active?: boolean;
    selectedPoints?: OutlineEditorSelectionPoint[];
    selectedAnchors?: number[];
    selectedComponents?: number[];
    selectedGuideHandle?: OutlineEditorGuideHandle | null;
    selectedSidebearingHandle?: unknown;
    selectedDrawingId?: string | null;
    glyphCanvas?: {
        updatePropertyPanel?: () => void;
        render?: () => void;
    };
    getCurrentDrawingModel?: () => Drawing | null;
    getCurrentGlyphModel?: () => Glyph | null;
    getCurrentDrawingId?: () => string | null;
    getRootStationModel?: () => Station | null;
};

type OutlineEditorDrawingLinkController = {
    isDrawingLinked?: (
        drawingId: string | null | undefined,
        glyphName?: string | null
    ) => boolean;
    setDrawingLinked?: (
        drawingId: string | null | undefined,
        linked: boolean,
        glyphName?: string | null
    ) => void;
};

function getOutlineEditorSelectionController(): OutlineEditorSelectionController | null {
    if (typeof window === 'undefined') {
        return null;
    }

    const outlineEditor = (window as Unsafe).glyphCanvas?.outlineEditor;
    if (!outlineEditor?.active) {
        return null;
    }

    return outlineEditor as OutlineEditorSelectionController;
}

function getOutlineEditorDrawingLinkController(): OutlineEditorDrawingLinkController | null {
    if (typeof window === 'undefined') {
        return null;
    }

    const outlineEditor = (window as Unsafe).glyphCanvas?.outlineEditor;
    if (
        !outlineEditor ||
        typeof outlineEditor.isDrawingLinked !== 'function' ||
        typeof outlineEditor.setDrawingLinked !== 'function'
    ) {
        return null;
    }

    return outlineEditor as OutlineEditorDrawingLinkController;
}

function refreshDrawingLinkageUi(
    glyphName: string | null,
    drawingId: string | null | undefined,
    linked: boolean
): void {
    if (typeof window === 'undefined') {
        return;
    }

    window.dispatchEvent(
        new CustomEvent('drawingLinkageChanged', {
            detail: { glyphName, layerId: drawingId ?? null, linked }
        })
    );

    const glyphCanvas = (window as Unsafe).glyphCanvas;
    void glyphCanvas?.updatePropertiesUI?.();
    glyphCanvas?.render?.();
}

function arePathsEqual(
    left: (string | number)[],
    right: (string | number)[]
): boolean {
    if (left.length !== right.length) {
        return false;
    }

    return left.every((segment, index) => segment === right[index]);
}

function areSameModelObject(
    left: ModelBase | null | undefined,
    right: ModelBase | null | undefined
): boolean {
    if (!left || !right) {
        return left === right;
    }

    if (left === right) {
        return true;
    }

    const leftFont = findFontForModelObject(left);
    const rightFont = findFontForModelObject(right);
    if (leftFont && rightFont && leftFont !== rightFont) {
        return false;
    }

    return arePathsEqual(left.getPath(), right.getPath());
}

function getPathIndex(modelObj: ModelBase, segmentName: string): number | null {
    const path = modelObj.getPath();
    for (let index = path.length - 2; index >= 0; index--) {
        if (path[index] !== segmentName) {
            continue;
        }

        const nextSegment = path[index + 1];
        if (typeof nextSegment === 'number') {
            return nextSegment;
        }
    }

    return null;
}

function getSelectableObjectSelected(
    target: Node | Component | Anchor,
    isSelectedInEditor: (
        outlineEditor: NonNullable<
            ReturnType<typeof getOutlineEditorSelectionController>
        >
    ) => boolean
): boolean {
    const outlineEditor = getOutlineEditorSelectionController();
    const drawing = getDrawingForSelectableObject(target);
    if (
        !outlineEditor ||
        !drawing ||
        !isDrawingActiveInOutlineEditor(drawing, outlineEditor)
    ) {
        return false;
    }
    return isSelectedInEditor(outlineEditor);
}

function setSelectableObjectSelected(
    target: Node | Component | Anchor,
    value: boolean
): void {
    assertModelMutationAllowed();
    const drawing = getDrawingForSelectableObject(target);
    if (!drawing) {
        return;
    }

    const currentSelection = drawing.selection;
    drawing.selection = value
        ? [...currentSelection, target]
        : currentSelection.filter((item) => !areSameModelObject(item, target));
}

function getDrawingForSelectableObject(value: unknown): Drawing | null {
    if (value instanceof Anchor) {
        const parent = value.parent();
        return parent instanceof Drawing ? parent : null;
    }

    if (value instanceof Guide) {
        const parent = value.parent();
        return parent instanceof Drawing ? parent : null;
    }

    if (value instanceof Component) {
        const parentShape = value.parent();
        const parentDrawing =
            parentShape instanceof Shape ? parentShape.parent() : null;
        return parentDrawing instanceof Drawing ? parentDrawing : null;
    }

    if (value instanceof Node) {
        const parentPath = value.parent();
        if (parentPath instanceof Path) {
            const pathParent = parentPath.parent();
            if (pathParent instanceof Drawing) {
                return pathParent;
            }
            if (pathParent instanceof Shape) {
                const parentDrawing = pathParent.parent();
                return parentDrawing instanceof Drawing ? parentDrawing : null;
            }
        }
    }

    return null;
}

function getCurrentOutlineEditorDrawing(
    outlineEditor: OutlineEditorSelectionController
): Drawing | null {
    const currentDrawing = outlineEditor.getCurrentDrawingModel?.();
    return currentDrawing instanceof Drawing ? currentDrawing : null;
}

function getCurrentOutlineEditorGlyph(
    outlineEditor: OutlineEditorSelectionController
): Glyph | null {
    const currentGlyph = outlineEditor.getCurrentGlyphModel?.();
    return currentGlyph instanceof Glyph ? currentGlyph : null;
}

function isDrawingActiveInOutlineEditor(
    drawing: Drawing,
    outlineEditor: OutlineEditorSelectionController
): boolean {
    const currentDrawing = getCurrentOutlineEditorDrawing(outlineEditor);
    if (currentDrawing) {
        return areSameModelObject(drawing, currentDrawing);
    }

    const currentDrawingId =
        outlineEditor.getCurrentDrawingId?.() ??
        outlineEditor.selectedDrawingId ??
        null;
    if (!currentDrawingId || drawing.id !== currentDrawingId) {
        return false;
    }

    const currentGlyph = getCurrentOutlineEditorGlyph(outlineEditor);
    const drawingGlyph = drawing.parent();
    if (currentGlyph instanceof Glyph && drawingGlyph instanceof Glyph) {
        return areSameModelObject(currentGlyph, drawingGlyph);
    }

    return true;
}

function isStationActiveInOutlineEditor(
    station: Station,
    outlineEditor: OutlineEditorSelectionController
): boolean {
    const rootStation = outlineEditor.getRootStationModel?.();
    return (
        rootStation instanceof Station &&
        areSameModelObject(station, rootStation)
    );
}

function refreshOutlineEditorSelectionUi(
    outlineEditor: OutlineEditorSelectionController
): void {
    outlineEditor.glyphCanvas?.updatePropertyPanel?.();
    outlineEditor.glyphCanvas?.render?.();
}

function getPathOwningDrawing(path: Path): Drawing | null {
    const parent = path.parent();
    if (parent instanceof Drawing) {
        return parent;
    }

    if (parent instanceof Shape) {
        const drawing = parent.parent();
        return drawing instanceof Drawing ? drawing : null;
    }

    return null;
}

function dispatchDrawingFingerprintChanged(
    drawing: Drawing | null,
    previousFingerprint: string | null
): void {
    if (!drawing || typeof window === 'undefined') {
        return;
    }

    if (drawing.fingerprint === previousFingerprint) {
        return;
    }

    const glyph = drawing.parent();
    const glyphName = glyph instanceof Glyph ? glyph.name : null;
    if (!glyphName || !drawing.id) {
        return;
    }

    // Structural outline edits can change drawing compatibility fingerprints.
    window.dispatchEvent(
        new CustomEvent('drawingFingerprintChanged', {
            detail: {
                glyphName,
                layerId: drawing.id
            }
        })
    );
}

function assertOutlineEditorSelectionMutationAllowed(
    drawing: Drawing,
    outlineEditor: OutlineEditorSelectionController | null,
    nextSelection: SelectableDrawingObject[]
): OutlineEditorSelectionController {
    if (!outlineEditor) {
        if (nextSelection.length === 0) {
            return null as never;
        }

        throw new Error(
            'Cannot update UI selection while outline editing is inactive.'
        );
    }

    if (!isDrawingActiveInOutlineEditor(drawing, outlineEditor)) {
        if (nextSelection.length === 0) {
            return outlineEditor;
        }

        throw new Error(
            'Cannot update selection on a drawing that is not the active outline-editor drawing.'
        );
    }

    return outlineEditor;
}

export function buildInterpolationRustBatchOperations(
    metadata: InterpolationRustBatchMetadata
): TransactionBufferedOperation[] {
    const operations: TransactionBufferedOperation[] = [];

    if (metadata.axesOperation) {
        operations.push({
            op: 'set',
            path: ['axes'],
            oldValue: metadata.axesOperation.oldValue ?? undefined,
            newValue: metadata.axesOperation.newValue
        });
    }

    if (metadata.mastersOperation) {
        operations.push({
            op: 'set',
            path: ['masters'],
            oldValue: metadata.mastersOperation.oldValue ?? undefined,
            newValue: metadata.mastersOperation.newValue
        });
    }

    if (metadata.instancesOperation) {
        operations.push({
            op: 'set',
            path: ['instances'],
            oldValue: metadata.instancesOperation.oldValue ?? undefined,
            newValue: metadata.instancesOperation.newValue
        });
    }

    operations.push(
        ...metadata.layerOperations.map((operation) => {
            const path = [
                'glyphs',
                operation.glyphName,
                'layers',
                operation.layerId
            ] as (string | number)[];
            if (
                operation.newValue === undefined ||
                operation.newValue === null
            ) {
                return {
                    op: 'remove' as const,
                    path,
                    oldValue: operation.oldValue,
                    newValue: undefined,
                    workerReplayTargets: [
                        {
                            glyphName: operation.glyphName,
                            layerId: operation.layerId
                        }
                    ]
                };
            }

            return {
                op: 'set' as const,
                path,
                oldValue: operation.oldValue,
                newValue: operation.newValue,
                applyMode: 'drawing-snapshot' as const,
                workerReplayTargets: [
                    {
                        glyphName: operation.glyphName,
                        layerId: operation.layerId
                    }
                ]
            };
        })
    );

    return operations;
}

/** A Yjs v1 update with no structs and no deletions (`[0, 0]` or empty). */
export function isEmptyYjsUpdate(update: Uint8Array): boolean {
    return (
        update.length === 0 || (update.length === 2 && !update[0] && !update[1])
    );
}

/**
 * Whether a worker batch edited anything. The worker encodes a batch with
 * no edits as the empty update `[0, 0]`, so packet lengths say nothing;
 * each per-document packet is inspected.
 */
export function workerBatchHasEdits(result: {
    update: Uint8Array;
    updates?: Array<{ documentId: string; update: Uint8Array }>;
}): boolean {
    if (!isEmptyYjsUpdate(result.update)) {
        return true;
    }
    return Boolean(
        result.updates?.some((packet) => !isEmptyYjsUpdate(packet.update))
    );
}

/**
 * Refuse a drawing about to be added to a glyph without a non-empty `id`, a
 * finite `width` and a station link in `master` (an explicit
 * `{ type: 'FreeFloating' }` for a free drawing). Nothing is filled in.
 */
function assertDrawingIdentityForWrite(
    drawingData: Babelfont.Layer,
    context: string
): void {
    const record = drawingData as unknown as Record<string, unknown>;
    if (typeof record.id !== 'string' || !record.id.length) {
        throw new RestingDrawingWriteError(
            'drawing id is not a non-empty string',
            context
        );
    }
    if (typeof record.width !== 'number' || !Number.isFinite(record.width)) {
        throw new RestingDrawingWriteError(
            'drawing width is not a finite number',
            context
        );
    }
    const stationViolation = describeDrawingStationViolation(record.master, {
        isBackground: record.is_background === true
    });
    if (stationViolation) {
        throw new RestingDrawingWriteError(stationViolation, context);
    }
}

/**
 * `format_specific` key on a station drawing that was a free drawing before
 * its station was added. The value is `{ location }`, the free drawing’s
 * location exactly as it was stored. Removing that station turns the drawing
 * back into a free drawing at that location.
 */
export const FORMER_FREE_DRAWING_KEY = 'com.counterpunch.formerFreeDrawing';

/**
 * A station drawing made from the free drawing `free`: the marker remembers
 * where the free drawing was.
 */
export function markFormerFreeDrawing(
    stationDrawing: Babelfont.Layer,
    free: Babelfont.Layer,
    context: string
): void {
    const location = free.location as unknown;
    if (!location || typeof location !== 'object' || Array.isArray(location)) {
        throw new RestingDrawingWriteError(
            'free drawing has no location to remember',
            context
        );
    }
    stationDrawing.format_specific = {
        ...(stationDrawing.format_specific ?? {}),
        [FORMER_FREE_DRAWING_KEY]: {
            location: cloneForHistory(location)
        }
    };
}

/**
 * The free drawing a marked station drawing goes back to when its station is
 * removed, or `null` for a drawing without the marker. A marker without a
 * location object throws: nothing is made up for it.
 */
export function freeDrawingFromFormerFreeDrawing(
    drawing: Babelfont.Layer,
    context: string
): Babelfont.Layer | null {
    const formatSpecific = drawing.format_specific;
    if (!formatSpecific || !(FORMER_FREE_DRAWING_KEY in formatSpecific)) {
        return null;
    }
    const marker = formatSpecific[FORMER_FREE_DRAWING_KEY] as unknown;
    const location =
        marker && typeof marker === 'object'
            ? (marker as { location?: unknown }).location
            : undefined;
    if (!location || typeof location !== 'object' || Array.isArray(location)) {
        throw new RestingDrawingWriteError(
            `“${FORMER_FREE_DRAWING_KEY}” has no location object`,
            context
        );
    }
    const restored = cloneForHistory(drawing);
    restored.master = { type: 'FreeFloating' } as Babelfont.LayerType;
    restored.location = cloneForHistory(
        location
    ) as Babelfont.Layer['location'];
    const restFormatSpecific = { ...formatSpecific };
    delete restFormatSpecific[FORMER_FREE_DRAWING_KEY];
    if (Object.keys(restFormatSpecific).length) {
        restored.format_specific = cloneForHistory(restFormatSpecific);
    } else {
        delete restored.format_specific;
    }
    return restored;
}

/**
 * `value` with every top-level key that only `other` has set to `null`.
 * A drawing snapshot is merged into the stored drawing key by key, and only
 * `null` deletes a key, so undo and redo of a drawing that loses a key (a
 * free drawing’s `location`, an emptied `format_specific`) need it named.
 */
function withDroppedDrawingKeysAsNull(
    value: unknown,
    other: unknown
): Record<string, unknown> {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
        throw new TypeError('A drawing snapshot must be an object.');
    }
    const result: Record<string, unknown> = cloneForHistory(
        value as Record<string, unknown>
    );
    if (other && typeof other === 'object' && !Array.isArray(other)) {
        for (const key of Object.keys(other)) {
            if (!(key in result)) {
                result[key] = null;
            }
        }
    }
    return result;
}

/**
 * A station edit the font worker refused: nothing of it was applied, the
 * font is as it was. `workerError` is what the worker reported.
 */
export class StationEditRefusedError extends Error {
    readonly workerError: unknown;

    constructor(edit: string, workerError: unknown) {
        const reason =
            workerError instanceof Error
                ? workerError.message
                : String(workerError);
        super(`Couldn’t ${edit}, so nothing was changed: ${reason}`);
        this.name = 'StationEditRefusedError';
        this.workerError = workerError;
    }
}

/**
 * Await a font worker batch for a station edit. A refusal (a drawing the
 * font doesn’t have, one drawing that fails, refused stored data) becomes a
 * {@link StationEditRefusedError} naming the edit; the caller has changed
 * nothing yet, so the font stays as it was.
 */
async function awaitStationWorkerBatch(
    edit: string,
    batch: Promise<RustBatchResult>
): Promise<RustBatchResult> {
    try {
        return await batch;
    } catch (error) {
        if (error instanceof StationEditRefusedError) {
            throw error;
        }
        throw new StationEditRefusedError(edit, error);
    }
}

/** Two stored JSON values are the same, key order aside. */
function sameStoredValue(a: unknown, b: unknown): boolean {
    if (a === b) {
        return true;
    }
    if (
        !a ||
        !b ||
        typeof a !== 'object' ||
        typeof b !== 'object' ||
        Array.isArray(a) !== Array.isArray(b)
    ) {
        return false;
    }
    if (Array.isArray(a)) {
        const other = b as unknown[];
        return (
            a.length === other.length &&
            a.every((entry, index) => sameStoredValue(entry, other[index]))
        );
    }
    const left = a as Record<string, unknown>;
    const right = b as Record<string, unknown>;
    const keys = Object.keys(left);
    return (
        keys.length === Object.keys(right).length &&
        keys.every(
            (key) =>
                Object.prototype.hasOwnProperty.call(right, key) &&
                sameStoredValue(left[key], right[key])
        )
    );
}

/** What removing stations does to one glyph’s stored drawings. */
export interface StationRemovalDrawingPlan {
    /** Drawings removed with their station. */
    removeIds: string[];
    /** Drawings rewritten in place, keyed by their unchanged id. */
    replacements: Array<{ id: string; layer: Babelfont.Layer }>;
}

function drawingLinkNamesStation(
    drawing: Babelfont.Layer,
    stationIds: readonly string[]
): boolean {
    const link = drawing.master as { master?: unknown } | undefined;
    return typeof link?.master === 'string' && stationIds.includes(link.master);
}

/**
 * What removing `stationIds` does to the drawings of glyph `glyphName`, the
 * same rules the font worker follows:
 *
 * - A drawing at a removed station is removed, or goes back to being the
 *   free drawing it was before its station was added
 *   ({@link FORMER_FREE_DRAWING_KEY}).
 * - A background drawing belongs to the drawing whose `background_layer_id`
 *   names it. A removed drawing takes its background with it; a drawing that
 *   goes back to being a free drawing takes its background along (free, at
 *   the same location) when the background is linked to a removed station.
 * - A background linked to a removed station whose drawing stays follows
 *   that drawing: it takes its station link and location.
 * - A background linked to a removed station that no drawing owns goes with
 *   its station.
 *
 * Nothing is filled in: a drawing or background without an id, a staying
 * drawing without a station link, or drawings that disagree on where their
 * shared background goes throw before anything changes.
 */
export function planStationRemovalDrawings(
    glyphName: string,
    drawings: readonly Babelfont.Layer[],
    stationIds: readonly string[]
): StationRemovalDrawingPlan {
    const plan: StationRemovalDrawingPlan = {
        removeIds: [],
        replacements: []
    };
    // Each removed station drawing: the free drawing it goes back to, or
    // `null` when it is removed.
    const outcomes = new Map<string, Babelfont.Layer | null>();
    for (const drawing of drawings) {
        if (
            drawing.is_background ||
            !drawingLinkNamesStation(drawing, stationIds)
        ) {
            continue;
        }
        const stationId = (drawing.master as { master: string }).master;
        const context = `removing station “${stationId}” from glyph “${glyphName}”`;
        if (typeof drawing.id !== 'string' || !drawing.id.length) {
            throw new RestingDrawingWriteError(
                'drawing id is not a non-empty string',
                context
            );
        }
        if (outcomes.has(drawing.id)) {
            continue;
        }
        const restored = freeDrawingFromFormerFreeDrawing(drawing, context);
        outcomes.set(drawing.id, restored);
        if (restored) {
            plan.replacements.push({ id: drawing.id, layer: restored });
        } else {
            plan.removeIds.push(drawing.id);
        }
    }

    const handledBackgrounds = new Set<string>();
    for (const background of drawings) {
        if (!background.is_background) {
            continue;
        }
        const namesRemovedStation = drawingLinkNamesStation(
            background,
            stationIds
        );
        const backgroundId = background.id;
        if (typeof backgroundId !== 'string' || !backgroundId.length) {
            if (namesRemovedStation) {
                throw new Error(
                    `Can’t remove the station: glyph “${glyphName}” has a background drawing without an id linked to it.`
                );
            }
            continue;
        }
        if (handledBackgrounds.has(backgroundId)) {
            continue;
        }
        handledBackgrounds.add(backgroundId);
        const removedOwners: string[] = [];
        const stayingOwners: Babelfont.Layer[] = [];
        for (const owner of drawings) {
            if (
                owner.is_background ||
                owner.background_layer_id !== backgroundId
            ) {
                continue;
            }
            if (typeof owner.id === 'string' && outcomes.has(owner.id)) {
                removedOwners.push(owner.id);
                continue;
            }
            if (
                namesRemovedStation &&
                (typeof owner.id !== 'string' || !owner.id.length)
            ) {
                throw new Error(
                    `Can’t remove the station: background drawing “${backgroundId}” of glyph “${glyphName}” is linked to it, and a drawing without an id that stays owns it.`
                );
            }
            stayingOwners.push(owner);
        }
        if (!namesRemovedStation) {
            // Linked elsewhere: it goes only when every drawing that owns it
            // is removed, and stays with any that remains.
            if (
                stayingOwners.length === 0 &&
                removedOwners.length > 0 &&
                removedOwners.every((id) => outcomes.get(id) === null)
            ) {
                plan.removeIds.push(backgroundId);
            }
            continue;
        }

        if (stayingOwners.length) {
            // It belongs to drawings that stay: it takes their station link
            // and location, which they must share.
            let link: { master: unknown; location: unknown } | null = null;
            for (const owner of stayingOwners) {
                const master = owner.master as unknown;
                if (
                    !master ||
                    typeof master !== 'object' ||
                    Array.isArray(master)
                ) {
                    throw new Error(
                        `Can’t remove the station: drawing “${owner.id}” of glyph “${glyphName}”, which owns background drawing “${backgroundId}”, has no station link.`
                    );
                }
                const candidate = { master, location: owner.location };
                if (!link) {
                    link = candidate;
                } else if (
                    !sameStoredValue(link.master, candidate.master) ||
                    !sameStoredValue(link.location, candidate.location)
                ) {
                    throw new Error(
                        `Can’t remove the station: the drawings of glyph “${glyphName}” that own background drawing “${backgroundId}” sit at different locations.`
                    );
                }
            }
            const relinked = cloneForHistory(background);
            relinked.master = cloneForHistory(
                link!.master
            ) as Babelfont.Layer['master'];
            if (link!.location === undefined) {
                delete relinked.location;
            } else {
                relinked.location = cloneForHistory(
                    link!.location
                ) as Babelfont.Layer['location'];
            }
            plan.replacements.push({ id: backgroundId, layer: relinked });
            continue;
        }

        const locations = removedOwners
            .map((id) => outcomes.get(id))
            .filter((restored): restored is Babelfont.Layer => !!restored)
            .map((restored) => restored.location);
        if (!locations.length) {
            plan.removeIds.push(backgroundId);
            continue;
        }
        if (
            locations.some(
                (location) => !sameStoredValue(location, locations[0])
            )
        ) {
            throw new Error(
                `Can’t remove the station: the drawings of glyph “${glyphName}” that own background drawing “${backgroundId}” go back to different locations.`
            );
        }
        const moved = cloneForHistory(background);
        moved.master = { type: 'FreeFloating' } as Babelfont.LayerType;
        moved.location = cloneForHistory(
            locations[0]
        ) as Babelfont.Layer['location'];
        plan.replacements.push({ id: backgroundId, layer: moved });
    }
    // Every rewritten record must be one that may be stored, checked here
    // so the removal is refused before anything changes, never half-way.
    for (const { id, layer } of plan.replacements) {
        assertDrawingIdentityForWrite(
            layer,
            `removing stations from glyph “${glyphName}”, drawing “${id}”`
        );
    }
    return plan;
}

/**
 * Replace base per-document packets with refined ones by document id. A
 * refine pass only re-encodes the documents it touched, so every other base
 * packet must survive.
 */
export function mergeDocumentUpdatePackets(
    base: Array<{ documentId: string; update: Uint8Array }> | undefined,
    refined: Array<{ documentId: string; update: Uint8Array }>
): Array<{ documentId: string; update: Uint8Array }> {
    const refinedById = new Map(
        refined.map((packet) => [packet.documentId, packet])
    );
    const merged = (base ?? []).map(
        (packet) => refinedById.get(packet.documentId) ?? packet
    );
    const baseIds = new Set((base ?? []).map((packet) => packet.documentId));
    for (const packet of refined) {
        if (!baseIds.has(packet.documentId)) {
            merged.push(packet);
        }
    }
    return merged;
}

/**
 * Apply a worker-authored Yjs update. Trailing history/document args are
 * omitted when there are no per-document packets so callers keep the
 * three-argument contract used for core-only batches.
 */
export function applyWorkerGeneratedYjsUpdate(
    bridge: {
        applyLocalGeneratedYjsUpdate: (
            update: Uint8Array,
            operations: TransactionBufferedOperation[],
            label: string | null,
            historyTarget?: TransactionHistoryTarget | null,
            documentUpdates?: Array<{
                documentId: string;
                update: Uint8Array;
            }>,
            postApplyOperations?: TransactionBufferedOperation[]
        ) => unknown;
    },
    update: Uint8Array,
    operations: TransactionBufferedOperation[],
    label: string | null,
    documentUpdates?: Array<{ documentId: string; update: Uint8Array }>,
    postApplyOperations?: TransactionBufferedOperation[]
): unknown {
    assertModelMutationAllowed();
    if (documentUpdates?.length || postApplyOperations?.length) {
        return bridge.applyLocalGeneratedYjsUpdate(
            update,
            operations,
            label,
            null,
            documentUpdates?.length ? documentUpdates : undefined,
            postApplyOperations?.length ? postApplyOperations : undefined
        );
    }
    return bridge.applyLocalGeneratedYjsUpdate(update, operations, label);
}

/**
 * DecomposedAffine transformation utilities
 * Based on babelfont-ts implementation
 */
export class DecomposedAffineTransform {
    /**
     * Convert DecomposedAffine to affine matrix [a, b, c, d, e, f]
     * Handles the transform order (Glyphs vs RestOfTheWorld)
     */
    static toAffine(
        decomposed: Babelfont.DecomposedAffine
    ): [number, number, number, number, number, number] {
        return decomposedAffineToAffine(decomposed);
    }

    /**
     * Create identity transform
     */
    static identity(
        order?: Babelfont.TransformOrder
    ): Babelfont.DecomposedAffine {
        return createIdentityDecomposedAffine(order);
    }

    /**
     * Convert an affine matrix [a, b, c, d, e, f] to DecomposedAffine.
     * Mirrors babelfont-rs canonical decomposition for legacy affine input.
     */
    static fromAffine(
        affine: number[],
        order?: Babelfont.TransformOrder
    ): Babelfont.DecomposedAffine {
        return affineToDecomposedAffine(affine, order);
    }
}

/**
 * Mark the current font as dirty when data is modified
 */
function markFontDirty(): void {
    if (typeof window !== 'undefined' && window.fontManager?.currentFont) {
        window.fontManager.currentFont.markDirty();
        console.log('[BabelfontModel]', '✏️ Font marked as dirty');
    } else {
        console.warn(
            '[BabelfontModel]',
            '⚠️ Cannot mark font dirty - no currentFont'
        );
    }
}

/**
 * Record a property change in the PatchSyncEngine and mark the font dirty.
 * If no PatchSyncEngine is available, falls back to just marking dirty.
 */

/** Check if the bridge supports granular recording (has recordChange). */
function bridgeHasRecording(bridge: unknown): boolean {
    return !!bridge && typeof (bridge as any).recordChange === 'function';
}

function pluginSettingsBag(
    formatSpecific: Record<string, Unsafe> | undefined
): Record<string, { values?: Record<string, Unsafe> }> | undefined {
    if (!formatSpecific) {
        return undefined;
    }
    const flat = formatSpecific['com.counterpunch.plugin-settings'];
    if (flat && typeof flat === 'object' && !Array.isArray(flat)) {
        return flat as Record<string, { values?: Record<string, Unsafe> }>;
    }
    const com = formatSpecific.com;
    if (!com || typeof com !== 'object' || Array.isArray(com)) {
        return undefined;
    }
    const counterpunch = (com as Record<string, Unsafe>).counterpunch;
    if (
        !counterpunch ||
        typeof counterpunch !== 'object' ||
        Array.isArray(counterpunch)
    ) {
        return undefined;
    }
    const nested = (counterpunch as Record<string, Unsafe>)['plugin-settings'];
    if (!nested || typeof nested !== 'object' || Array.isArray(nested)) {
        return undefined;
    }
    return nested as Record<string, { values?: Record<string, Unsafe> }>;
}

function collectChangedKerningGroupMembers(
    oldGroups: Record<string, string[]> | undefined,
    nextGroups: Record<string, string[]> | undefined
): Set<string> {
    const changed = new Set<string>();
    const groupNames = new Set([
        ...Object.keys(oldGroups ?? {}),
        ...Object.keys(nextGroups ?? {})
    ]);
    for (const groupName of groupNames) {
        const before = new Set(oldGroups?.[groupName] ?? []);
        const after = new Set(nextGroups?.[groupName] ?? []);
        for (const glyphName of before) {
            if (!after.has(glyphName)) {
                changed.add(glyphName);
            }
        }
        for (const glyphName of after) {
            if (!before.has(glyphName)) {
                changed.add(glyphName);
            }
        }
    }
    return changed;
}

function isModelTrackChangesEnabled(
    modelObj: ModelBase | null | undefined
): boolean {
    let cur: unknown = modelObj;
    while (cur && typeof cur === 'object') {
        const record = cur as {
            _trackChanges?: boolean;
            parent?: () => unknown;
        };
        if (typeof record._trackChanges === 'boolean') {
            return record._trackChanges;
        }
        cur = typeof record.parent === 'function' ? record.parent() : null;
    }
    return true;
}

function recordAndMarkDirty(
    modelObj: ModelBase,
    prop: string,
    oldVal: unknown,
    newVal: unknown
): void {
    if (!isModelTrackChangesEnabled(modelObj)) {
        return;
    }
    recordPathChangeAndMarkDirty(
        [...modelObj.getPath(), prop],
        oldVal,
        newVal,
        modelObj
    );
}

function canUseDirectRustCascade(owner?: ModelBase): boolean {
    if (suppressModelRecordingDepth > 0) {
        return true;
    }
    if (owner && !isModelTrackChangesEnabled(owner)) {
        return true;
    }
    return !bridgeHasRecording(getPatchSyncEngine());
}

function recordPathChangeAndMarkDirty(
    path: (string | number)[],
    oldVal: unknown,
    newVal: unknown,
    owner?: ModelBase
): void {
    if (
        suppressModelRecordingDepth > 0 ||
        (owner && !isModelTrackChangesEnabled(owner))
    ) {
        return;
    }

    const bridge = getPatchSyncEngine();
    if (bridgeHasRecording(bridge) && path.length > 0) {
        const last = path[path.length - 1];
        (bridge as any).recordChange(path.slice(0, -1), last, oldVal, newVal);
        return;
    }
    markFontDirty();
}

/**
 * Record a path-level node change. Coordinate-only edits emit one packed
 * position per changed node; topology changes replace the path nodes array.
 */
function recordGranularNodesChange(
    basePath: (string | number)[],
    oldNodes: Babelfont.Node[],
    newNodes: Babelfont.Node[],
    owner?: ModelBase
): void {
    if (
        suppressModelRecordingDepth > 0 ||
        (owner && !isModelTrackChangesEnabled(owner))
    ) {
        return;
    }

    const bridge = getPatchSyncEngine();
    if (!bridgeHasRecording(bridge)) {
        markFontDirty();
        return;
    }

    if (topologyEqualsForNodes(oldNodes, newNodes)) {
        const shapesIndex = basePath.lastIndexOf('shapes');
        if (shapesIndex < 0) {
            recordPathChangeAndMarkDirty(
                [...basePath, 'nodes'],
                oldNodes,
                newNodes,
                owner
            );
            return;
        }
        const drawingPath = basePath.slice(0, shapesIndex);
        const count = Math.min(oldNodes.length, newNodes.length);
        for (let i = 0; i < count; i++) {
            const previous = oldNodes[i];
            const next = newNodes[i];
            if (
                !previous ||
                !next ||
                (previous.x === next.x && previous.y === next.y)
            ) {
                continue;
            }
            const nodeId = next.id || previous.id || generateStableId();
            if (!next.id) {
                next.id = nodeId;
            }
            recordPathChangeAndMarkDirty(
                [...drawingPath, 'nodePositionsById', nodeId],
                `${previous.x} ${previous.y}`,
                `${next.x} ${next.y}`,
                owner
            );
        }
        return;
    }

    recordPathChangeAndMarkDirty(
        [...basePath, 'nodes'],
        oldNodes,
        newNodes,
        owner
    );
}

function recordDrawingShapesGeometryChange(
    drawingPath: (string | number)[],
    oldShapes: unknown[],
    newShapes: unknown[],
    owner?: ModelBase
): void {
    if (owner && !isModelTrackChangesEnabled(owner)) {
        return;
    }
    if (oldShapes.length !== newShapes.length) {
        recordPathChangeAndMarkDirty(
            [...drawingPath, 'shapes'],
            oldShapes,
            newShapes,
            owner
        );
        return;
    }

    let topologyChanged = false;
    for (let i = 0; i < newShapes.length; i++) {
        const oldShape = oldShapes[i] as Unsafe | undefined;
        const newShape = newShapes[i] as Unsafe | undefined;
        const oldNodes = Array.isArray(oldShape?.nodes)
            ? (oldShape.nodes as Babelfont.Node[])
            : null;
        const newNodes = Array.isArray(newShape?.nodes)
            ? (newShape.nodes as Babelfont.Node[])
            : null;
        if (oldNodes && newNodes) {
            if (
                oldShape?.id !== newShape?.id ||
                oldShape?.closed !== newShape?.closed ||
                oldShape?.direction !== newShape?.direction ||
                !isDeepEqual(
                    oldShape?.format_specific,
                    newShape?.format_specific
                ) ||
                !topologyEqualsForNodes(oldNodes, newNodes)
            ) {
                topologyChanged = true;
                break;
            }
        } else if (
            Boolean(oldNodes) !== Boolean(newNodes) ||
            oldShape?.id !== newShape?.id ||
            oldShape?.reference !== newShape?.reference ||
            !isDeepEqual(oldShape?.location, newShape?.location) ||
            !isDeepEqual(oldShape?.format_specific, newShape?.format_specific)
        ) {
            topologyChanged = true;
            break;
        }
    }

    if (topologyChanged) {
        recordPathChangeAndMarkDirty(
            [...drawingPath, 'shapes'],
            oldShapes,
            newShapes,
            owner
        );
        return;
    }

    for (let i = 0; i < newShapes.length; i++) {
        const oldShape = oldShapes[i] as Unsafe | undefined;
        const newShape = newShapes[i] as Unsafe | undefined;
        if (Array.isArray(oldShape?.nodes) && Array.isArray(newShape?.nodes)) {
            recordGranularNodesChange(
                [...drawingPath, 'shapes', i],
                oldShape.nodes as Babelfont.Node[],
                newShape.nodes as Babelfont.Node[],
                owner
            );
            continue;
        }
        if (!isDeepEqual(oldShape?.transform, newShape?.transform)) {
            recordPathChangeAndMarkDirty(
                [...drawingPath, 'shapes', i, 'transform'],
                oldShape?.transform,
                newShape?.transform,
                owner
            );
        }
    }
}

function recomputeMetricsKeysForModelDrawing(
    drawing: Drawing | null | undefined
): void {
    const bridge = getPatchSyncEngine() as any;

    if (
        !drawing ||
        drawing.is_background ||
        suppressMetricsKeyRecomputeDepth > 0 ||
        suppressModelRecordingDepth > 0 ||
        bridge?._suppressRecording ||
        bridge?._isSyncing
    ) {
        return;
    }

    const glyph = drawing.parent();
    const font =
        glyph instanceof Glyph ? (glyph.parent() as Font | null) : null;
    if (!font || !glyph?.name) {
        return;
    }

    font.recomputeMetricsKeys(new Set([glyph.name]), {
        stationId: drawing.getStation?.()?.id ?? undefined
    });
}

function recomputeMetricsKeysForSelectableObject(
    modelObj: SelectableDrawingObject | null | undefined
): void {
    recomputeMetricsKeysForModelDrawing(
        modelObj ? getDrawingForSelectableObject(modelObj) : null
    );
}

function recordMutationAndMarkDirty(
    kind: 'add' | 'remove',
    path: (string | number)[],
    value: unknown,
    owner?: ModelBase
): void {
    if (
        suppressModelRecordingDepth > 0 ||
        (owner && !isModelTrackChangesEnabled(owner))
    ) {
        return;
    }

    const bridge = getPatchSyncEngine();
    const method = kind === 'add' ? 'recordAdd' : 'recordRemove';
    if (bridge && typeof (bridge as any)[method] === 'function') {
        (bridge as any)[method](path, cloneForHistory(value));
        return;
    }
    markFontDirty();
}

function recordAddAndMarkDirty(
    path: (string | number)[],
    value: unknown,
    owner?: ModelBase
): void {
    recordMutationAndMarkDirty('add', path, value, owner);
}

function recordRemoveAndMarkDirty(
    path: (string | number)[],
    oldValue: unknown,
    owner?: ModelBase
): void {
    recordMutationAndMarkDirty('remove', path, oldValue, owner);
}

function withBridgeTransaction<T>(
    label: string,
    compileChangeSource: string,
    compileEditType: string | null,
    fn: () => T,
    owner?: ModelBase
): T {
    if (owner && !isModelTrackChangesEnabled(owner)) {
        return fn();
    }
    return runBridgeTransaction(
        getPatchSyncEngine(),
        label,
        null,
        {
            compileChangeSource,
            compileEditType
        },
        fn
    );
}

function getCurrentSourcePlugin(): FilesystemPlugin | null {
    const plugin = window.fontManager?.currentFont?.sourcePlugin;
    if (
        plugin &&
        typeof plugin.getCachedCanAddGlyphs === 'function' &&
        typeof plugin.canAddGlyphs === 'function'
    ) {
        return plugin as FilesystemPlugin;
    }
    return null;
}

function assertCanAddGlyphs(additionalGlyphCount: number): void {
    const plugin = getCurrentSourcePlugin();
    if (!plugin) {
        return;
    }
    const gate = plugin.getCachedCanAddGlyphs(additionalGlyphCount);
    if (!gate.allowed) {
        throw new Error(gate.reason || 'Glyph limit reached');
    }
}

function stationTopologyGateForFont(font: Font): StationTopologyGate {
    if (getCurrentWindowFontModel() !== font) {
        return { allowed: true };
    }
    // Not `fontManager.currentFont`: that getter rewrites window.currentFontModel.
    const openedFonts = (window as Unsafe).fontManager?.openedFonts as
        Map<string, { fontModel?: unknown; sourcePlugin?: Unsafe }> | undefined;
    for (const openedFont of openedFonts?.values?.() ?? []) {
        if (openedFont?.fontModel === font) {
            const plugin = openedFont.sourcePlugin;
            return typeof plugin?.getStationTopologyGate === 'function'
                ? plugin.getStationTopologyGate()
                : { allowed: true };
        }
    }
    return { allowed: true };
}

function assertStationTopologyChangeAllowed(font: Font | null): void {
    if (!font) {
        return;
    }
    const gate = stationTopologyGateForFont(font);
    if (!gate.allowed) {
        throw new Error(gate.reason || 'Stations cannot be changed right now');
    }
}

function notifyCatalogGlyphCount(): void {
    const plugin = getCurrentSourcePlugin() as {
        syncCatalogGlyphCount?: () => void;
    } | null;
    plugin?.syncCatalogGlyphCount?.();
}

function getGlyphMetricFormatSpecificKey(side: SidebearingSide): string {
    return side === 'left'
        ? GLYPHS_GLYPH_METRIC_LEFT_KEY
        : GLYPHS_GLYPH_METRIC_RIGHT_KEY;
}

function getDrawingMetricFormatSpecificKey(side: SidebearingSide): string {
    return side === 'left'
        ? GLYPHS_LAYER_METRIC_LEFT_KEY
        : GLYPHS_LAYER_METRIC_RIGHT_KEY;
}

function normalizeMetricsKeyValue(
    value: string | undefined | null
): string | undefined {
    if (typeof value !== 'string') {
        return undefined;
    }

    const trimmed = value.trim();
    return trimmed ? trimmed : undefined;
}

function localMetricsKeyStorageToPublic(
    value: string | undefined | null
): string | undefined {
    const normalized = normalizeMetricsKeyValue(value);
    if (!normalized) {
        return undefined;
    }

    return normalized.startsWith('=') ? `=${normalized}` : `==${normalized}`;
}

function localMetricsKeyPublicToStorage(
    value: string | undefined | null,
    font?: Font
): string | undefined {
    const normalized = normalizeMetricsKeyValue(value);
    if (!normalized) {
        return undefined;
    }

    const localBody = normalized.startsWith('==')
        ? normalized.slice(2)
        : normalized;
    if (!localBody) {
        return undefined;
    }

    if (localBody.startsWith('=')) {
        return localBody;
    }

    if (isPlainNumericText(localBody)) {
        return localBody;
    }

    if (font) {
        const glyphMatch = matchGlyphNamePrefix(
            font._getGlyphNameSet(),
            localBody
        );
        if (glyphMatch && glyphMatch.rest === '') {
            return localBody;
        }
    }

    return `=${localBody}`;
}

function roundMetricValue(value: number): number {
    return Math.round(value);
}

const SIDEBEARING_METRIC_LABELS = {
    width: 'width',
    left: 'left sidebearing',
    right: 'right sidebearing'
} as const;

/**
 * Refuse a drawing metric that is not a finite number. A drawing's width is
 * never filled in or guessed: an invalid value is an error the caller
 * surfaces.
 */
function assertFiniteDrawingMetric(
    metric: keyof typeof SIDEBEARING_METRIC_LABELS,
    value: unknown
): asserts value is number {
    if (typeof value !== 'number' || !Number.isFinite(value)) {
        throw new TypeError(
            `The ${SIDEBEARING_METRIC_LABELS[metric]} must be a finite number, not “${String(value)}”.`
        );
    }
}

function appendMapArrayValue<Key, Value>(
    map: Map<Key, Value[]>,
    key: Key,
    value: Value
): void {
    const existingValues = map.get(key);
    if (existingValues) {
        existingValues.push(value);
        return;
    }

    map.set(key, [value]);
}

function getModelFormatSpecific(
    modelObj: ModelBase
): Record<string, Unsafe> | undefined {
    return (modelObj.toJSON() as { format_specific?: Record<string, Unsafe> })
        .format_specific;
}

function setFormatSpecificKey(
    modelObj: ModelBase,
    key: string,
    value: string | Record<string, Unsafe> | undefined
): void {
    assertModelMutationAllowed();
    const data = modelObj.toJSON() as {
        format_specific?: Record<string, Unsafe>;
    };

    if (value === undefined) {
        if (!data.format_specific || !(key in data.format_specific)) {
            return;
        }

        const oldValue = cloneForHistory(data.format_specific[key]);
        delete data.format_specific[key];

        if (!isModelTrackChangesEnabled(modelObj)) {
            return;
        }

        try {
            const bridge = getPatchSyncEngine();
            if (bridge && typeof (bridge as any).recordRemove === 'function') {
                (bridge as any).recordRemove(
                    [...modelObj.getPath(), 'format_specific', key],
                    oldValue
                );
            }
            markFontDirty();
        } catch (error) {
            data.format_specific[key] = oldValue;
            throw error;
        }
        return;
    }

    if (!data.format_specific) {
        // Assign a non-empty object directly: typed RustDoc slots omit empty
        // `FormatSpecific` maps on serialization (`skip_serializing_if = is_empty`),
        // so assigning `{}` and reading `data.format_specific` back yields `undefined`.
        data.format_specific = { [key]: value };
        try {
            recordPathChangeAndMarkDirty(
                [...modelObj.getPath(), 'format_specific', key],
                undefined,
                value,
                modelObj
            );
        } catch (error) {
            delete data.format_specific;
            throw error;
        }
        return;
    }

    const formatSpecific = data.format_specific;
    const hadKey = Object.prototype.hasOwnProperty.call(formatSpecific, key);
    const oldValue = cloneForHistory(formatSpecific[key]);
    formatSpecific[key] = value;
    try {
        recordPathChangeAndMarkDirty(
            [...modelObj.getPath(), 'format_specific', key],
            oldValue,
            value,
            modelObj
        );
    } catch (error) {
        if (hadKey) {
            formatSpecific[key] = oldValue;
        } else {
            delete formatSpecific[key];
        }
        throw error;
    }
}

/**
 * Why a typed metrics key must not be stored, or null when it may be.
 * A key must name a glyph that exists in the font (loaded or not), so it can
 * never point at nothing. Keys a font was opened with are left alone.
 */
export function metricsKeyInputRejection(
    font: Font,
    rawKey: string
): string | null {
    const input = rawKey.trim();
    if (!input || isPlainNumericText(input)) {
        return null;
    }
    const parsed = parseMetricsKey(font, input);
    if (!('error' in parsed)) {
        return null;
    }
    if (parsed.error.startsWith('Unknown glyph reference')) {
        const body = input.replace(/^==?/, '').replace(/^\|/, '');
        const name =
            body.match(
                /^(.*?)(?:@[+-]?\d+(?:\.\d+)?.*|[+\-*/][+-]?\d+(?:\.\d+)?)?$/
            )?.[1] || body;
        return `There is no glyph “${name}” in this font, so the metrics key was not changed.`;
    }
    return `“${input}” is not a valid metrics key, so it was not changed.`;
}

function metricsKeyReferencesAnyGlyph(
    font: Font,
    rawKey: string | undefined,
    targetNames: ReadonlySet<string>
): boolean {
    if (!rawKey) return false;
    const parsed = parseMetricsKey(font, rawKey);
    if ('error' in parsed) return false;
    if (parsed.kind === 'reference' && parsed.glyphName) {
        return targetNames.has(parsed.glyphName);
    }
    return (parsed.referencedGlyphNames || []).some((name) =>
        targetNames.has(name)
    );
}

function parseMetricsKey(
    font: Font,
    rawKey: string
): ParsedMetricsKey | { error: string } {
    return parseMetricsKeyText(rawKey, font._getGlyphNameSet());
}

function applyMetricOperation(
    value: number,
    operation: { operator: '+' | '-' | '*' | '/'; value: number } | null
): number | null {
    if (!operation) {
        return value;
    }

    switch (operation.operator) {
        case '+':
            return value + operation.value;
        case '-':
            return value - operation.value;
        case '*':
            return value * operation.value;
        case '/':
            if (Math.abs(operation.value) < 1e-8) {
                return null;
            }
            return value / operation.value;
    }
}

const MUTATING_ARRAY_METHODS = new Set([
    'copyWithin',
    'fill',
    'pop',
    'push',
    'reverse',
    'shift',
    'sort',
    'splice',
    'unshift'
]);
const MUTATING_MAP_METHODS = new Set(['set', 'delete', 'clear']);
const MUTATING_SET_METHODS = new Set(['add', 'delete', 'clear']);

const liveMutableProxyTargets = new WeakMap<object, object>();
const readOnlyCollectionProxyCache = new WeakMap<object, object>();

function cloneForHistory<T>(value: T): T {
    if (value === null || value === undefined) {
        return value;
    }

    const valueType = typeof value;
    if (valueType === 'string' || valueType === 'boolean') {
        return value;
    }
    if (valueType === 'number') {
        return (Number.isFinite(value) ? value : null) as T;
    }
    if (valueType === 'bigint') {
        return Number(value) as T;
    }
    if (valueType === 'function' || valueType === 'symbol') {
        return undefined as T;
    }

    if (value instanceof Map || value instanceof Set) {
        return cloneSerializableHistoryValue(value) as T;
    }

    const fast = clonePlainJsonFast(value, new Set<object>());
    if (fast !== CLONE_FALLBACK && fast !== undefined) {
        return fast as T;
    }

    try {
        return JSON.parse(JSON.stringify(value));
    } catch (error) {
        if (!(error instanceof TypeError)) {
            throw error;
        }
    }

    return cloneSerializableHistoryValue(value) as T;
}

export function cloneSerializableHistoryValue(
    value: unknown,
    seen = new WeakMap<object, unknown>()
): unknown {
    if (value === null || value === undefined) {
        return value;
    }

    const valueType = typeof value;
    if (
        valueType === 'string' ||
        valueType === 'number' ||
        valueType === 'boolean'
    ) {
        return value;
    }

    if (valueType === 'bigint') {
        return Number(value);
    }

    if (valueType === 'function' || valueType === 'symbol') {
        return undefined;
    }

    if (Array.isArray(value)) {
        if (seen.has(value)) {
            return seen.get(value);
        }

        const clone: unknown[] = [];
        seen.set(value, clone);
        for (const item of value) {
            clone.push(cloneSerializableHistoryValue(item, seen));
        }
        return clone;
    }

    if (value instanceof Map) {
        const clone: Record<string, unknown> = {};
        seen.set(value, clone);
        for (const [key, entryValue] of value) {
            const clonedValue = cloneSerializableHistoryValue(entryValue, seen);
            if (clonedValue !== undefined) {
                clone[String(key)] = clonedValue;
            }
        }
        return clone;
    }

    if (value instanceof Set) {
        const clone: unknown[] = [];
        seen.set(value, clone);
        for (const entryValue of value) {
            clone.push(cloneSerializableHistoryValue(entryValue, seen));
        }
        return clone;
    }

    if (value instanceof Date) {
        return new Date(value.getTime());
    }

    if (value instanceof ArrayBuffer) {
        return value.slice(0);
    }

    if (ArrayBuffer.isView(value)) {
        return new Uint8Array(
            value.buffer.slice(
                value.byteOffset,
                value.byteOffset + value.byteLength
            )
        );
    }

    if (typeof value === 'object') {
        if (seen.has(value)) {
            return seen.get(value);
        }

        const prototype = Object.getPrototypeOf(value);
        if (prototype === Object.prototype || prototype === null) {
            const clone: Record<string, unknown> = {};
            seen.set(value, clone);

            for (const [key, entryValue] of Object.entries(value)) {
                const clonedValue = cloneSerializableHistoryValue(
                    entryValue,
                    seen
                );
                if (clonedValue !== undefined) {
                    clone[key] = clonedValue;
                }
            }

            return clone;
        }
    }

    return undefined;
}

export function unwrapLiveMutableValue<T>(value: T): T {
    if (!value || typeof value !== 'object') {
        return value;
    }
    return (liveMutableProxyTargets.get(value as object) as T) ?? value;
}

function getLiveMutableValue<T>(
    modelObj: ModelBase,
    prop: string,
    value: T,
    getCurrentValue: () => T
): T {
    return getPreciseLiveMutableValue(
        [...modelObj.getPath(), prop],
        value,
        getCurrentValue,
        modelObj
    );
}

function getPreciseLiveMutableValue<T>(
    pathPrefix: (string | number)[],
    value: T,
    getCurrentValue: () => T,
    owner?: ModelBase
): T {
    if (!value || typeof value !== 'object') {
        return value;
    }

    const localProxyCache = new WeakMap<object, object>();

    const restoreArrayContents = (
        target: unknown[],
        snapshot: unknown[]
    ): void => {
        target.length = 0;
        for (let i = 0; i < snapshot.length; i++) {
            if (i in snapshot) {
                target[i] = snapshot[i];
            }
        }
        target.length = snapshot.length;
    };

    const restoreCollectionContents = (
        target: object,
        snapshot: unknown
    ): void => {
        if (Array.isArray(target) && Array.isArray(snapshot)) {
            restoreArrayContents(target, snapshot);
        } else if (target instanceof Map && snapshot instanceof Map) {
            target.clear();
            for (const [k, v] of snapshot) {
                target.set(k, v);
            }
        } else if (target instanceof Set && snapshot instanceof Set) {
            target.clear();
            for (const v of snapshot) {
                target.add(v);
            }
        }
    };

    const wrap = (
        currentValue: unknown,
        currentPath: (string | number)[]
    ): unknown => {
        if (!currentValue || typeof currentValue !== 'object') {
            return currentValue;
        }

        const cachedProxy = localProxyCache.get(currentValue as object);
        if (cachedProxy) {
            return cachedProxy;
        }

        const proxy = new Proxy(currentValue as object, {
            get(target, key, receiver) {
                const result = Reflect.get(target, key, receiver);

                if (
                    typeof key === 'string' &&
                    typeof result === 'function' &&
                    ((Array.isArray(target) &&
                        MUTATING_ARRAY_METHODS.has(key)) ||
                        (target instanceof Map &&
                            MUTATING_MAP_METHODS.has(key)) ||
                        (target instanceof Set &&
                            MUTATING_SET_METHODS.has(key)))
                ) {
                    return (...args: unknown[]) => {
                        assertModelMutationAllowed();
                        const nextArgs = args.map(unwrapLiveMutableValue);
                        return withBridgeTransaction(
                            `Edit ${String(currentPath[currentPath.length - 1] ?? 'array')}`,
                            'model-edit',
                            null,
                            () => {
                                const oldValue = cloneForHistory(target);
                                const operationResult = Reflect.apply(
                                    result,
                                    target,
                                    nextArgs
                                );
                                try {
                                    recordPathChangeAndMarkDirty(
                                        currentPath,
                                        oldValue,
                                        cloneForHistory(target),
                                        owner
                                    );
                                } catch (error) {
                                    restoreCollectionContents(target, oldValue);
                                    throw error;
                                }
                                return operationResult;
                            },
                            owner
                        );
                    };
                }

                if (typeof result === 'function') {
                    const useRawTarget =
                        target instanceof Map ||
                        target instanceof Set ||
                        (Array.isArray(target) &&
                            (key === 'indexOf' ||
                                key === 'lastIndexOf' ||
                                key === 'includes'));
                    return (...args: unknown[]) =>
                        Reflect.apply(
                            result,
                            useRawTarget ? target : receiver,
                            args.map(unwrapLiveMutableValue)
                        );
                }

                const nextPath =
                    Array.isArray(target) && isArrayIndexKey(key)
                        ? currentPath.concat(Number(key))
                        : currentPath.concat(String(key));
                return wrap(result, nextPath);
            },

            set(target, key, nextValue, receiver) {
                assertModelMutationAllowed();
                const unwrappedValue = unwrapLiveMutableValue(nextValue);
                const applyAndRecordProxySet = (
                    path: (string | number)[],
                    oldValue: unknown,
                    readNext: () => unknown,
                    rollback: () => void
                ): boolean => {
                    const success = Reflect.set(
                        target,
                        key,
                        unwrappedValue,
                        receiver
                    );
                    try {
                        recordPathChangeAndMarkDirty(
                            path,
                            oldValue,
                            cloneForHistory(readNext()),
                            owner
                        );
                    } catch (error) {
                        rollback();
                        throw error;
                    }
                    return success;
                };

                if (Array.isArray(target)) {
                    if (key === 'length') {
                        const oldArray = cloneForHistory(target);
                        return applyAndRecordProxySet(
                            currentPath,
                            oldArray,
                            () => target,
                            () => restoreArrayContents(target, oldArray)
                        );
                    }

                    if (isArrayIndexKey(key)) {
                        const index = Number(key);
                        const oldLength = target.length;
                        const hadIndex = index in target;
                        const oldElement = cloneForHistory(
                            (target as unknown[])[index]
                        );
                        return applyAndRecordProxySet(
                            currentPath.concat(index),
                            oldElement,
                            () => (target as unknown[])[index],
                            () => {
                                if (hadIndex) {
                                    (target as unknown[])[index] = oldElement;
                                } else {
                                    delete (target as unknown[])[index];
                                }
                                target.length = oldLength;
                            }
                        );
                    }
                }

                const propPath = currentPath.concat(String(key));
                const hadKey = Object.prototype.hasOwnProperty.call(
                    target,
                    key
                );
                const readProp = () =>
                    Array.isArray(target)
                        ? (target as Unsafe)[key]
                        : Reflect.get(target, key, receiver);
                const oldValue = cloneForHistory(readProp());
                return applyAndRecordProxySet(
                    propPath,
                    oldValue,
                    readProp,
                    () => {
                        if (hadKey) {
                            Reflect.set(target, key, oldValue, receiver);
                        } else {
                            Reflect.deleteProperty(target, key);
                        }
                    }
                );
            },

            deleteProperty(target, key) {
                assertModelMutationAllowed();
                if (Array.isArray(target)) {
                    const oldValue = cloneForHistory(target);
                    const success = Reflect.deleteProperty(target, key);
                    try {
                        recordPathChangeAndMarkDirty(
                            currentPath,
                            oldValue,
                            cloneForHistory(target),
                            owner
                        );
                    } catch (error) {
                        restoreArrayContents(target, oldValue);
                        throw error;
                    }
                    return success;
                }

                const propPath = currentPath.concat(String(key));
                const hadKey = Object.prototype.hasOwnProperty.call(
                    target,
                    key
                );
                const oldValue = cloneForHistory(Reflect.get(target, key));
                const success = Reflect.deleteProperty(target, key);
                try {
                    recordRemoveAndMarkDirty(propPath, oldValue, owner);
                } catch (error) {
                    if (hadKey) {
                        Reflect.set(target, key, oldValue);
                    }
                    throw error;
                }
                return success;
            }
        });

        liveMutableProxyTargets.set(proxy, currentValue as object);
        localProxyCache.set(currentValue as object, proxy);
        return proxy;
    };

    return wrap(getCurrentValue(), pathPrefix) as T;
}

function isArrayIndexKey(key: PropertyKey): boolean {
    return typeof key === 'string' && /^\d+$/.test(key);
}

function getReadOnlyCollectionValue<T>(value: T, errorMessage: string): T {
    if (!Array.isArray(value)) {
        return value;
    }

    const cachedProxy = readOnlyCollectionProxyCache.get(value as object);
    if (cachedProxy) {
        return cachedProxy as T;
    }

    const proxy = new Proxy(value as unknown as object, {
        get(target, key, receiver) {
            const result = Reflect.get(target, key, receiver);

            if (
                typeof key === 'string' &&
                MUTATING_ARRAY_METHODS.has(key) &&
                typeof result === 'function'
            ) {
                return () => {
                    throw new TypeError(errorMessage);
                };
            }

            if (typeof result === 'function') {
                return (...args: unknown[]) =>
                    Reflect.apply(result, target, args);
            }

            return result;
        },

        set(target, key, nextValue, receiver) {
            if (key === 'length' || isArrayIndexKey(key)) {
                throw new TypeError(errorMessage);
            }

            assertModelMutationAllowed();
            return Reflect.set(target, key, nextValue, receiver);
        },

        deleteProperty(target, key) {
            if (key === 'length' || isArrayIndexKey(key)) {
                throw new TypeError(errorMessage);
            }

            assertModelMutationAllowed();
            return Reflect.deleteProperty(target, key);
        }
    });

    readOnlyCollectionProxyCache.set(value as object, proxy);
    return proxy as T;
}

/**
 * Get the global PatchSyncEngine instance, if available.
 */
function getPatchSyncEngine(): PatchSyncEngine | null {
    if (typeof window !== 'undefined') {
        const w = window as Unsafe;
        return w.patchSyncEngine ?? w.changeBridge ?? null;
    }
    return null;
}

type WorkerGeneratedUpdateBridge = PatchSyncEngine & {
    applyLocalGeneratedYjsUpdate?: (
        update: Uint8Array,
        operations: TransactionBufferedOperation[],
        label: string | null,
        historyTarget?: TransactionHistoryTarget | null,
        documentUpdates?: Array<{
            documentId: string;
            update: Uint8Array;
        }>,
        postApplyOperations?: TransactionBufferedOperation[]
    ) => unknown;
};

function getWorkerUpdateBridge(): WorkerGeneratedUpdateBridge | null {
    return getPatchSyncEngine() as WorkerGeneratedUpdateBridge | null;
}

function isDevelopmentMode(): boolean {
    if (typeof window === 'undefined') {
        return false;
    }

    return typeof window.isDevelopment === 'function'
        ? window.isDevelopment()
        : false;
}

function isTaggedDrawingType(value: Unsafe): boolean {
    if (!value || typeof value !== 'object' || !('type' in value)) {
        return false;
    }

    const taggedValue = value as { type?: Unsafe; master?: Unsafe };

    if (taggedValue.type === 'FreeFloating') {
        return !('master' in taggedValue) || taggedValue.master === undefined;
    }

    if (
        (taggedValue.type === 'DefaultForMaster' ||
            taggedValue.type === 'AssociatedWithMaster') &&
        typeof taggedValue.master === 'string'
    ) {
        return true;
    }

    return false;
}

function assertTaggedDrawingStation(station: Unsafe, context: string): void {
    if (!isDevelopmentMode() || station === undefined) {
        return;
    }

    if (!isTaggedDrawingType(station)) {
        let formatted = '[unserializable]';
        try {
            formatted = JSON.stringify(station);
        } catch (_error) {
            formatted = '[unserializable]';
        }

        throw new Error(
            `[BabelfontModel] Non-tagged drawing.station detected at ${context}. Received: ${formatted}`
        );
    }
}

/** A number as the property panel shows it: at most four decimals. */
function formatReprNumber(value: number): string {
    return String(Number(value.toFixed(4)));
}

function formatReprDegrees(radians: number): string {
    return `${formatReprNumber((radians * 180) / Math.PI)}°`;
}

/** `wght=400 wdth=100`, the way locations read in printed objects. */
function formatReprLocation(location: DesignspaceLocation | undefined): string {
    return Object.entries(location || {})
        .map(([axis, value]) => `${axis}=${formatReprNumber(Number(value))}`)
        .join(' ');
}

function formatReprName(
    name: string | Babelfont.I18NDictionary | undefined
): string {
    if (typeof name === 'string') return name;
    return name?.dflt || name?.en || Object.values(name || {})[0] || 'unnamed';
}

function getFormatSpecificValue(
    owner: ModelBase
): Record<string, Unsafe> | undefined {
    const record = owner.toJSON() as {
        format_specific?: Record<string, Unsafe>;
    };
    return getLiveMutableValue(
        owner,
        'format_specific',
        record.format_specific,
        () =>
            (owner.toJSON() as { format_specific?: Record<string, Unsafe> })
                .format_specific
    );
}

function snapshotIfRustProxy<T>(value: T): T {
    if (
        value &&
        typeof value === 'object' &&
        getRustDocHandle(value) !== null
    ) {
        return JSON.parse(JSON.stringify(value)) as T;
    }
    return value;
}

function setFormatSpecificValue(
    owner: ModelBase,
    value: Record<string, Unsafe> | undefined
): void {
    assertModelMutationAllowed();
    const record = owner.toJSON() as {
        format_specific?: Record<string, Unsafe>;
    };
    const hadKey = Object.prototype.hasOwnProperty.call(
        record,
        'format_specific'
    );
    const old = snapshotIfRustProxy(record.format_specific);
    record.format_specific = value;
    try {
        recordAndMarkDirty(owner, 'format_specific', old, value);
    } catch (error) {
        if (hadKey) {
            record.format_specific = old;
        } else {
            delete record.format_specific;
        }
        throw error;
    }
}

/**
 * Base class for model objects backed by Rust `RustDocStore` (no JS `_data` copy).
 */
abstract class ModelBase<TData = Unsafe, TParent = Unsafe> {
    protected _parentObject: TParent | null = null;

    constructor(parentObject: TParent | null = null) {
        this._parentObject = parentObject;
    }

    protected abstract get _currentData(): TData;

    protected _setDataProp<K extends keyof TData & string>(
        key: K,
        value: TData[K]
    ): TData[K] {
        assertModelMutationAllowed();
        const data = this._currentData as Record<string, unknown>;
        const hadKey = Object.prototype.hasOwnProperty.call(data, key);
        const old = snapshotIfRustProxy(data[key] as TData[K]);
        data[key] = value;
        try {
            recordAndMarkDirty(this, key, old, value);
        } catch (error) {
            if (hadKey) {
                data[key] = old;
            } else {
                delete data[key];
            }
            throw error;
        }
        return old;
    }

    protected _getLiveProp<K extends keyof TData & string>(key: K): TData[K] {
        return getLiveMutableValue(
            this,
            key,
            this._currentData[key],
            () => this._currentData[key]
        );
    }

    get format_specific(): Record<string, Unsafe> | undefined {
        return getFormatSpecificValue(this);
    }

    set format_specific(value: Record<string, Unsafe> | undefined) {
        setFormatSpecificValue(this, value);
    }

    /**
     * Get the live Rust-backed view for this object (serializes via Proxy.toJSON()).
     */
    toJSON(): TData {
        return this._currentData;
    }

    /**
     * Get the parent object in the hierarchy
     * @returns The parent object, or null if this is the root Font object
     */
    parent(): TParent | null {
        return this._parentObject;
    }

    /**
     * Get the path segment that identifies this object within its parent.
     * Override in subclasses. Returns an empty array for root objects.
     */
    getPathSegment(): (string | number)[] {
        return [];
    }

    /**
     * Build the full path from the font root to this object by walking
     * the parent chain.
     */
    getPath(): (string | number)[] {
        const segments: (string | number)[][] = [];
        let current: ModelBase | null = this as ModelBase;
        while (current) {
            const seg = current.getPathSegment();
            if (seg.length > 0) {
                segments.push(seg);
            }
            const p = current.parent();
            current = p instanceof ModelBase ? p : null;
        }
        segments.reverse();
        return segments.flat();
    }
}

/**
 * Base class for objects that are elements in an array
 */
abstract class ArrayElementBase<
    TData = Unsafe,
    TParent = Unsafe
> extends ModelBase<TData, TParent> {
    protected _parent: TData[];
    protected _index: number;

    constructor(
        parent: TData[],
        index: number,
        parentObject: TParent | null = null
    ) {
        super(parentObject);
        this._parent = parent;
        this._index = index;
    }

    /**
     * Get current data (handles index changes)
     */
    protected get data(): TData {
        return this._parent[this._index];
    }

    protected override get _currentData(): TData {
        return this.data;
    }

    /** True when this element still indexes into `array`. */
    isBoundToArray(array: TData[]): boolean {
        if (this._parent === array) return true;
        const h1 = getRustDocHandle(this._parent);
        const h2 = getRustDocHandle(array);
        return h1 !== null && h1 === h2;
    }

    /**
     * Update underlying data reference and mark font as dirty
     */
    protected set data(value: TData) {
        assertModelMutationAllowed();
        this._parent[this._index] = value;
        markFontDirty();
    }

    toJSON(): TData {
        return this.data;
    }
}

/**
 * Point in a path
 */
export class Node extends ArrayElementBase<Babelfont.Node, Path> {
    /** Stable identifier for CRDT addressing. Generated on load; preserved across edits. */
    get id(): string | undefined {
        return this.data.id;
    }

    getPathSegment(): (string | number)[] {
        return ['nodes', this._index];
    }

    /** Whether this node is selected in the active outline editor. */
    get selected(): boolean {
        const contourIndex = getPathIndex(this, 'shapes');
        const nodeIndex = getPathIndex(this, 'nodes');
        if (contourIndex === null || nodeIndex === null) {
            return false;
        }
        return getSelectableObjectSelected(this, (outlineEditor) =>
            (outlineEditor.selectedPoints || []).some(
                (point) =>
                    point.contourIndex === contourIndex &&
                    point.nodeIndex === nodeIndex
            )
        );
    }

    set selected(value: boolean) {
        setSelectableObjectSelected(this, value);
    }

    private _setCoordinate(axis: 'x' | 'y', value: number): void {
        assertModelMutationAllowed();
        if (this.data[axis] === value) {
            return;
        }
        const path = this.parent();
        if (path instanceof Path) {
            if (canUseDirectRustCascade(this)) {
                const drawing = getDrawingForSelectableObject(this);
                const shapeIdx = getPathIndex(path, 'shapes');
                const addr = (
                    drawing as unknown as {
                        _getRustDocAddress?: () => {
                            handle: number;
                            glyphIdx: number;
                            layerIdx: number;
                        } | null;
                    }
                )?._getRustDocAddress?.();
                if (addr && shapeIdx !== null) {
                    const nextX = axis === 'x' ? value : this.x;
                    const nextY = axis === 'y' ? value : this.y;
                    const mutated = runRustMoveNodeAndCascade(
                        addr.handle,
                        addr.glyphIdx,
                        addr.layerIdx,
                        shapeIdx,
                        this._index,
                        nextX,
                        nextY,
                        0
                    );
                    if (mutated) {
                        drawing?.invalidateLayoutCache();
                        const font = drawing?.parent()?.parent() as Font | null;
                        for (const name of mutated) {
                            const g = font?.findGlyph(name);
                            if (g) {
                                for (const d of g.drawings || []) {
                                    d.invalidateLayoutCache();
                                }
                            }
                        }
                        return;
                    }
                }
                this.data[axis] = value;
                recomputeMetricsKeysForSelectableObject(this);
                return;
            }
            const bridge = getPatchSyncEngine();
            if (!bridgeHasRecording(bridge)) {
                this.data[axis] = value;
                markFontDirty();
                recomputeMetricsKeysForSelectableObject(this);
                return;
            }
            const nodeId = this.data.id;
            const basePath = path.getPath();
            const shapesIndex = basePath.lastIndexOf('shapes');
            if (nodeId && shapesIndex >= 0) {
                const oldX = this.x;
                const oldY = this.y;
                const oldCoord = axis === 'x' ? oldX : oldY;
                const runNodeMove = () => {
                    assertModelMutationAllowed();
                    this.data[axis] = value;
                    try {
                        recordPathChangeAndMarkDirty(
                            [
                                ...basePath.slice(0, shapesIndex),
                                'nodePositionsById',
                                nodeId
                            ],
                            `${oldX} ${oldY}`,
                            `${axis === 'x' ? value : oldX} ${axis === 'y' ? value : oldY}`,
                            this
                        );
                    } catch (error) {
                        this.data[axis] = oldCoord;
                        throw error;
                    }
                    recomputeMetricsKeysForSelectableObject(this);
                };
                if (
                    bridge &&
                    !bridge.inTransaction &&
                    typeof bridge.beginTransaction === 'function'
                ) {
                    withBridgeTransaction(
                        'Move node',
                        'outline',
                        null,
                        runNodeMove,
                        this
                    );
                } else {
                    runNodeMove();
                }
                return;
            }
            const oldCoord = this.data[axis];
            const oldNodes = path
                .toJSON()
                .nodes.map((node) => cloneNodeData(node));
            this.data[axis] = value;
            try {
                recordGranularNodesChange(
                    basePath,
                    oldNodes,
                    path.toJSON().nodes,
                    this
                );
            } catch (error) {
                this.data[axis] = oldCoord;
                throw error;
            }
        } else {
            this.data[axis] = value;
            markFontDirty();
        }
        recomputeMetricsKeysForSelectableObject(this);
    }

    get x(): number {
        const path = this._parentObject;
        if (path instanceof Path) {
            const addr = path._getRustDocAddress();
            if (addr) {
                const v = getRustDocBackend().doc_node_get_x(
                    addr.handle,
                    addr.glyphIdx,
                    addr.layerIdx,
                    addr.shapeIdx,
                    this._index
                );
                if (!Number.isNaN(v)) return v;
            }
        }
        return this.data.x;
    }

    set x(value: number) {
        this._setCoordinate('x', value);
    }

    get y(): number {
        const path = this._parentObject;
        if (path instanceof Path) {
            const addr = path._getRustDocAddress();
            if (addr) {
                const v = getRustDocBackend().doc_node_get_y(
                    addr.handle,
                    addr.glyphIdx,
                    addr.layerIdx,
                    addr.shapeIdx,
                    this._index
                );
                if (!Number.isNaN(v)) return v;
            }
        }
        return this.data.y;
    }

    set y(value: number) {
        this._setCoordinate('y', value);
    }

    get nodetype(): Babelfont.NodeType {
        return this.data.nodetype;
    }

    private _setPathNodeField<K extends 'nodetype' | 'smooth'>(
        field: K,
        value: Babelfont.Node[K]
    ): void {
        assertModelMutationAllowed();
        if (this.data[field] === value) {
            return;
        }
        const path = this.parent();
        if (path instanceof Path) {
            if (
                suppressModelRecordingDepth > 0 ||
                !isModelTrackChangesEnabled(this)
            ) {
                this.data[field] = value;
                return;
            }
            if (!bridgeHasRecording(getPatchSyncEngine())) {
                this.data[field] = value;
                markFontDirty();
                return;
            }
            const oldValue = this.data[field];
            const oldNodes = path
                .toJSON()
                .nodes.map((node) => cloneNodeData(node));
            this.data[field] = value;
            try {
                recordGranularNodesChange(
                    path.getPath(),
                    oldNodes,
                    path.toJSON().nodes,
                    this
                );
            } catch (error) {
                this.data[field] = oldValue;
                throw error;
            }
        } else {
            this.data[field] = value;
            markFontDirty();
        }
    }

    set nodetype(value: Babelfont.NodeType) {
        this._setPathNodeField('nodetype', value);
    }

    get smooth(): boolean | undefined {
        return this.data.smooth;
    }

    set smooth(value: boolean | undefined) {
        this._setPathNodeField('smooth', value);
    }

    // Every model class names itself here: the bundle is minified, so
    // `constructor.name` is mangled, and Python’s fonteditor.py reads this
    // tag to wrap the object as its model class.
    get [Symbol.toStringTag](): string {
        return 'Node';
    }

    toString(): string {
        const smooth = this.smooth ? ' smooth' : '';
        return `<Node (${formatReprNumber(this.x)}, ${formatReprNumber(this.y)}) ${this.nodetype}${smooth}>`;
    }
}

/**
 * Path (contour) in a drawing
 */
export class Path extends ArrayElementBase<PathData, Drawing | Shape> {
    /** Stable identifier for CRDT addressing. Generated on load; preserved across edits. */
    get id(): string | undefined {
        return this.data.id;
    }

    private _nodeWrappers: Node[] | null = null;
    private _lazyNodesProxy: Node[] | null = null;

    /** @internal Fast O(1) RustDoc address if this Path is backed by RustDocStore. */
    _getRustDocAddress(): {
        handle: number;
        glyphIdx: number;
        layerIdx: number;
        shapeIdx: number;
    } | null {
        const parentObj = this._parentObject;
        if (parentObj instanceof Drawing) {
            const addr = parentObj._getRustDocAddress();
            if (addr && getRustDocHandle(this._parent) === addr.handle) {
                return { ...addr, shapeIdx: this._index };
            }
            return null;
        }
        if (parentObj instanceof Shape) {
            const drawing = parentObj.parent();
            if (drawing instanceof Drawing) {
                const addr = drawing._getRustDocAddress();
                if (addr) {
                    return { ...addr, shapeIdx: (parentObj as Unsafe)._index };
                }
            }
        }
        return null;
    }

    private getMutableNodeArray(): Babelfont.Node[] {
        if (!Array.isArray(this.data.nodes)) {
            throw new TypeError('Path nodes must be arrays.');
        }
        return this.data.nodes;
    }

    private withDrawingFingerprintChangeEvent<T>(fn: () => T): T {
        const drawing = getPathOwningDrawing(this);
        const previousFingerprint = drawing?.fingerprint ?? null;
        const result = fn();
        dispatchDrawingFingerprintChanged(drawing, previousFingerprint);
        return result;
    }

    getPathSegment(): (string | number)[] {
        // When wrapped by Shape.asPath(), Shape already provides ['shapes', idx]
        if (this._parentObject instanceof Shape) return [];
        return ['shapes', this._index];
    }

    get nodes(): Node[] {
        const addr = this._getRustDocAddress();
        if (addr) {
            if (!this._lazyNodesProxy) {
                const pathSelf = this;
                const readOnlyMsg =
                    'Path.nodes is a read-only collection view. Use appendNode(), insertNode(), or removeNode() for structural edits.';
                const getLen = (): number => {
                    const a = pathSelf._getRustDocAddress();
                    if (!a) return pathSelf.getMutableNodeArray().length;
                    const len = getRustDocBackend().doc_node_count(
                        a.handle,
                        a.glyphIdx,
                        a.layerIdx,
                        a.shapeIdx
                    );
                    return len >= 0
                        ? len
                        : pathSelf.getMutableNodeArray().length;
                };
                const materializeAll = (): Node[] => {
                    const nodeArray = pathSelf.getMutableNodeArray();
                    if (
                        !pathSelf._nodeWrappers ||
                        pathSelf._nodeWrappers.length !== nodeArray.length ||
                        (pathSelf._nodeWrappers.length > 0 &&
                            !pathSelf._nodeWrappers[0].isBoundToArray(
                                nodeArray
                            ))
                    ) {
                        pathSelf._nodeWrappers = nodeArray.map(
                            (_: Babelfont.Node, i: number) =>
                                new Node(nodeArray, i, pathSelf)
                        );
                    }
                    return pathSelf._nodeWrappers;
                };
                const target: Node[] = [];
                this._lazyNodesProxy = new Proxy(target, {
                    get(_t, key) {
                        if (key === 'length') {
                            return getLen();
                        }
                        if (
                            typeof key === 'string' &&
                            MUTATING_ARRAY_METHODS.has(key)
                        ) {
                            return () => {
                                throw new TypeError(readOnlyMsg);
                            };
                        }
                        if (typeof key === 'string') {
                            const idx = isArrayIndexKey(key) ? Number(key) : -1;
                            if (idx >= 0) {
                                const len = getLen();
                                if (idx >= len) return undefined;
                                return materializeAll()[idx];
                            }
                        }
                        if (key === Symbol.iterator) {
                            return function* () {
                                const all = materializeAll();
                                for (let i = 0; i < all.length; i++) {
                                    yield all[i];
                                }
                            };
                        }
                        const all = materializeAll();
                        const val = Reflect.get(all, key);
                        if (typeof val === 'function') {
                            return (...args: unknown[]) =>
                                Reflect.apply(val, all, args);
                        }
                        return val;
                    },
                    set(_t, key) {
                        if (key === 'length' || isArrayIndexKey(key)) {
                            throw new TypeError(readOnlyMsg);
                        }
                        assertModelMutationAllowed();
                        return true;
                    },
                    deleteProperty(_t, key) {
                        if (key === 'length' || isArrayIndexKey(key)) {
                            throw new TypeError(readOnlyMsg);
                        }
                        assertModelMutationAllowed();
                        return true;
                    },
                    has(_t, key) {
                        if (key === 'length') return true;
                        if (typeof key === 'string' && isArrayIndexKey(key)) {
                            return Number(key) < getLen();
                        }
                        return key in Array.prototype;
                    },
                    ownKeys() {
                        const len = getLen();
                        const keys: string[] = new Array(len + 1);
                        for (let i = 0; i < len; i++) keys[i] = String(i);
                        keys[len] = 'length';
                        return keys;
                    },
                    getOwnPropertyDescriptor(_t, key) {
                        if (key === 'length') {
                            return {
                                value: getLen(),
                                writable: true,
                                enumerable: false,
                                configurable: false
                            };
                        }
                        if (typeof key === 'string' && isArrayIndexKey(key)) {
                            const idx = Number(key);
                            if (idx < getLen()) {
                                return {
                                    value: materializeAll()[idx],
                                    writable: false,
                                    enumerable: true,
                                    configurable: true
                                };
                            }
                        }
                        return undefined;
                    }
                });
            }
            return this._lazyNodesProxy;
        }

        const nodeArray = this.getMutableNodeArray();

        // Create wrapper objects if needed
        if (
            !this._nodeWrappers ||
            this._nodeWrappers.length !== nodeArray.length ||
            (this._nodeWrappers.length > 0 &&
                !this._nodeWrappers[0].isBoundToArray(nodeArray))
        ) {
            this._nodeWrappers = nodeArray.map(
                (_: Babelfont.Node, i: number) => new Node(nodeArray, i, this)
            );
        }
        return getReadOnlyCollectionValue(
            this._nodeWrappers!,
            'Path.nodes is a read-only collection view. Use appendNode(), insertNode(), or removeNode() for structural edits.'
        );
    }

    private _commitNodes(
        oldNodes: Babelfont.Node[],
        nextNodes: Babelfont.Node[],
        closedChange?: { oldClosed: boolean; nextClosed: boolean }
    ): void {
        this.data.nodes = nextNodes;
        if (closedChange) {
            this.data.closed = closedChange.nextClosed;
        }
        this._nodeWrappers = null;
        try {
            recordGranularNodesChange(
                this.getPath(),
                oldNodes,
                nextNodes,
                this
            );
            if (closedChange) {
                recordAndMarkDirty(
                    this,
                    'closed',
                    closedChange.oldClosed,
                    closedChange.nextClosed
                );
            }
        } catch (error) {
            this.data.nodes = oldNodes;
            if (closedChange) {
                this.data.closed = closedChange.oldClosed;
            }
            this._nodeWrappers = null;
            throw error;
        }
    }

    private _recordNodeSpliceAndRecompute(
        oldNodes: Babelfont.Node[],
        nodeArray: Babelfont.Node[],
        rollback: () => void
    ): void {
        this._nodeWrappers = null; // Invalidate cache
        try {
            recordGranularNodesChange(
                this.getPath(),
                oldNodes,
                nodeArray,
                this
            );
        } catch (error) {
            rollback();
            this._nodeWrappers = null;
            throw error;
        }
        const drawing = this.parent()?.parent();
        recomputeMetricsKeysForModelDrawing(
            drawing instanceof Drawing ? drawing : null
        );
    }

    set nodes(value: Babelfont.Node[]) {
        assertModelMutationAllowed();
        this.withDrawingFingerprintChangeEvent(() => {
            assertModelMutationAllowed();
            const old = this.getMutableNodeArray().map((node) =>
                cloneNodeData(node)
            );
            this._commitNodes(old, value);
        });
    }

    get closed(): boolean {
        return !!this.data.closed;
    }

    set closed(value: boolean) {
        assertModelMutationAllowed();
        const nextClosed = Boolean(value);
        if (this.data.closed === nextClosed) {
            return;
        }
        this.withDrawingFingerprintChangeEvent(() => {
            assertModelMutationAllowed();
            const old = this.data.closed;
            const nodeArray = this.getMutableNodeArray();
            const oldNodes = nodeArray.map((node) => cloneNodeData(node));
            const normalizedNodes = normalizePathNodeArray(
                oldNodes,
                nextClosed
            );
            const nodesChanged = !isDeepEqual(oldNodes, normalizedNodes);
            withBridgeTransaction(
                nextClosed ? 'Close contour' : 'Open contour',
                'keyboard-outline',
                'outline',
                () => {
                    try {
                        if (nodesChanged) {
                            this.data.nodes = normalizedNodes;
                            this._nodeWrappers = null;
                            recordGranularNodesChange(
                                this.getPath(),
                                oldNodes,
                                normalizedNodes,
                                this
                            );
                        }
                        this.data.closed = nextClosed;
                        recordAndMarkDirty(this, 'closed', old, nextClosed);
                    } catch (error) {
                        if (nodesChanged) {
                            this.data.nodes = oldNodes;
                            this._nodeWrappers = null;
                        }
                        this.data.closed = old;
                        throw error;
                    }
                },
                this
            );
        });
    }

    get format_specific(): Record<string, Unsafe> | undefined {
        return getFormatSpecificValue(this);
    }

    set format_specific(value: Record<string, Unsafe> | undefined) {
        assertModelMutationAllowed();
        this.withDrawingFingerprintChangeEvent(() => {
            setFormatSpecificValue(this, value);
        });
    }

    /**
     * Whether this path subtracts from shapes below it (`fip001-boolean`).
     */
    get isSubtraction(): boolean {
        return pathHasSubtractionFlag(this.data.format_specific);
    }

    set isSubtraction(value: boolean) {
        assertModelMutationAllowed();
        if (this.isSubtraction === Boolean(value)) {
            return;
        }
        this.withDrawingFingerprintChangeEvent(() => {
            withBridgeTransaction(
                value ? 'Subtract paths' : 'Clear path subtraction',
                'keyboard-outline',
                null,
                () => {
                    setFormatSpecificKey(
                        this,
                        FIP001_BOOLEAN_KEY,
                        value ? FIP001_BOOLEAN_SUBTRACTION : undefined
                    );
                    const attr = {
                        ...(glyphsAttrFromFormatSpecific(
                            this.data.format_specific
                        ) || {})
                    };
                    if (value) {
                        attr[FIP001_BOOLEAN_KEY] = FIP001_BOOLEAN_SUBTRACTION;
                        setFormatSpecificKey(this, GLYPHS_ATTR_KEY, attr);
                    } else {
                        delete attr[FIP001_BOOLEAN_KEY];
                        setFormatSpecificKey(
                            this,
                            GLYPHS_ATTR_KEY,
                            Object.keys(attr).length > 0 ? attr : undefined
                        );
                    }
                },
                this
            );
        });
    }

    /**
     * Insert a node at the specified index
     * @example
     * path.insertNode(1, 150, 250, "Line")  # Insert at index 1
     */
    insertNode(
        index: number,
        x: number,
        y: number,
        nodetype: Babelfont.NodeType = 'Line' as Babelfont.NodeType,
        smooth?: boolean
    ): Node {
        assertModelMutationAllowed();
        return this.withDrawingFingerprintChangeEvent(() => {
            const nodeArray = this.getMutableNodeArray();
            const oldNodes = nodeArray.map((node) => cloneNodeData(node));
            const nodeData: Babelfont.Node = {
                id: generateStableId(),
                x,
                y,
                nodetype
            };
            if (smooth !== undefined) {
                nodeData.smooth = smooth;
            }

            nodeArray.splice(index, 0, nodeData);
            this._recordNodeSpliceAndRecompute(oldNodes, nodeArray, () => {
                nodeArray.splice(index, 1);
            });
            return new Node(nodeArray, index, this);
        });
    }

    /**
     * Remove a node at the specified index
     * @example
     * path.removeNode(0)  # Remove first node
     */
    removeNode(index: number): void {
        assertModelMutationAllowed();
        this.withDrawingFingerprintChangeEvent(() => {
            const nodeArray = this.getMutableNodeArray();
            const oldNodes = nodeArray.map((node) => cloneNodeData(node));
            if (index < 0 || index >= nodeArray.length) {
                return;
            }

            const [removedNode] = nodeArray.splice(index, 1);
            if (removedNode === undefined) {
                return;
            }
            this._recordNodeSpliceAndRecompute(oldNodes, nodeArray, () => {
                nodeArray.splice(index, 0, removedNode);
            });
        });
    }

    /**
     * Append a node to the end of the path
     * @example
     * path.appendNode(100, 200, "Line")
     * path.appendNode(300, 400, "Curve", smooth=True)
     */
    appendNode(
        x: number,
        y: number,
        nodetype: Babelfont.NodeType = 'Line' as Babelfont.NodeType,
        smooth?: boolean
    ): Node {
        assertModelMutationAllowed();
        return this.insertNode(
            this.getMutableNodeArray().length,
            x,
            y,
            nodetype,
            smooth
        );
    }

    _addPoint(
        segmentId: number,
        t: number,
        roundCoordinates: boolean = false
    ): number | null {
        return this.withDrawingFingerprintChangeEvent(() => {
            assertModelMutationAllowed();
            const nodeArray = this.getMutableNodeArray();
            const descriptors = buildPathSegmentDescriptors({
                nodes: nodeArray,
                closed: this.closed
            });
            const descriptor = descriptors.find(
                (candidate) => candidate.segmentId === segmentId
            );

            if (!descriptor) {
                return null;
            }

            const oldNodes = nodeArray.map((node) => cloneNodeData(node));
            const mutation = buildInsertedSegmentNodeArray(
                nodeArray,
                descriptor,
                t,
                this.closed
            );
            if (roundCoordinates) {
                for (const node of mutation.nodes) {
                    node.x = Math.round(node.x);
                    node.y = Math.round(node.y);
                }
            }

            this._commitNodes(oldNodes, mutation.nodes);
            return mutation.insertedNodeIndex;
        });
    }

    _appendLine(
        point: { x: number; y: number },
        edge: 'start' | 'end' = 'end'
    ): number | null {
        return this.withDrawingFingerprintChangeEvent(() => {
            assertModelMutationAllowed();
            if (
                !point ||
                !Number.isFinite(point.x) ||
                !Number.isFinite(point.y)
            ) {
                return null;
            }

            if (this.closed) {
                return null;
            }

            const nodeArray = this.getMutableNodeArray();
            const oldNodes = nodeArray.map((node) => cloneNodeData(node));
            let nextNodes: Babelfont.Node[];
            let insertedNodeIndex: number;

            if (!nodeArray.length) {
                nextNodes = [
                    {
                        x: point.x,
                        y: point.y,
                        nodetype: 'Move' as Babelfont.NodeType
                    }
                ];
                insertedNodeIndex = 0;
            } else if (edge === 'start') {
                nextNodes = [
                    {
                        x: point.x,
                        y: point.y,
                        nodetype: 'Move' as Babelfont.NodeType
                    },
                    cloneNodeData(nodeArray[0], {
                        nodetype: 'Line' as Babelfont.NodeType,
                        smooth: false
                    }),
                    ...nodeArray.slice(1).map((node) => cloneNodeData(node))
                ];
                insertedNodeIndex = 0;
            } else {
                nextNodes = [
                    ...nodeArray.map((node) => cloneNodeData(node)),
                    {
                        x: point.x,
                        y: point.y,
                        nodetype: 'Line' as Babelfont.NodeType
                    }
                ];
                insertedNodeIndex = nextNodes.length - 1;
            }

            this._commitNodes(oldNodes, nextNodes);
            return insertedNodeIndex;
        });
    }

    _closeOpenPath(): boolean {
        return this.withDrawingFingerprintChangeEvent(() => {
            assertModelMutationAllowed();
            if (this.closed) {
                return false;
            }

            const nodeArray = this.getMutableNodeArray();
            if (nodeArray.length < 3) {
                return false;
            }

            const oldNodes = nodeArray.map((node) => cloneNodeData(node));
            const oldClosed = this.data.closed;
            const nextNodes = nodeArray.map((node) => cloneNodeData(node));

            const normalizedFirstNodeType =
                nextNodes[0].nodetype === 'Move'
                    ? nextNodes.length >= 4 &&
                      nextNodes[1]?.nodetype === 'OffCurve' &&
                      nextNodes[nextNodes.length - 1]?.nodetype !== 'OffCurve'
                        ? (nextNodes[nextNodes.length - 1]
                              ?.nodetype as Babelfont.NodeType)
                        : ('Line' as Babelfont.NodeType)
                    : nextNodes[0].nodetype;

            nextNodes[0] = cloneNodeData(nextNodes[0], {
                nodetype: normalizedFirstNodeType,
                smooth:
                    normalizedFirstNodeType === 'Line'
                        ? false
                        : Boolean(nextNodes[0].smooth)
            });

            this._commitNodes(oldNodes, nextNodes, {
                oldClosed,
                nextClosed: true
            });
            return true;
        });
    }

    /**
     * Close an open path by merging the last node into the first.
     * The last node is removed and the first node's type changes
     * from Move to Line. Exact reverse of _openClosedPathAtNode.
     */
    _closeOpenPathByMerge(): boolean {
        return this.withDrawingFingerprintChangeEvent(() => {
            assertModelMutationAllowed();
            if (this.closed) {
                return false;
            }

            const nodeArray = this.getMutableNodeArray();
            if (nodeArray.length < 2) {
                return false;
            }

            const oldNodes = nodeArray.map((node) => cloneNodeData(node));
            const oldClosed = this.data.closed;

            const nextNodes = nodeArray
                .slice(0, -1)
                .map((node) => cloneNodeData(node));

            const normalizedNodes = normalizePathNodeArray(nextNodes, true);
            if (!normalizedNodes.length) {
                return false;
            }

            if (normalizedNodes[0].nodetype === 'Move') {
                normalizedNodes[0] = cloneNodeData(normalizedNodes[0], {
                    nodetype: 'Line' as Babelfont.NodeType,
                    smooth: false
                });
            } else if (normalizedNodes[0].smooth) {
                normalizedNodes[0] = cloneNodeData(normalizedNodes[0], {
                    smooth: false
                });
            }

            const finalizedNodes = promoteNodeToSmoothWhenEligible(
                normalizedNodes,
                0,
                true
            );

            this._commitNodes(oldNodes, finalizedNodes, {
                oldClosed,
                nextClosed: true
            });
            return true;
        });
    }

    /**
     * Open a closed path at the given on-curve node index.
     * The node is duplicated: one copy becomes the start (Move),
     * the other becomes the end. The overall shape is preserved.
     */
    _openClosedPathAtNode(nodeIndex: number): boolean {
        return this.withDrawingFingerprintChangeEvent(() => {
            assertModelMutationAllowed();
            if (!this.closed) {
                return false;
            }

            const nodeArray = this.getMutableNodeArray();
            if (nodeArray.length < 3) {
                return false;
            }

            const targetNode = nodeArray[nodeIndex];
            if (
                !targetNode ||
                isOffCurveNodeType(targetNode.nodetype) ||
                targetNode.nodetype === 'Move'
            ) {
                return false;
            }

            const oldNodes = nodeArray.map((node) => cloneNodeData(node));
            const oldClosed = this.data.closed;

            const rotated = [
                ...nodeArray.slice(nodeIndex),
                ...nodeArray.slice(0, nodeIndex)
            ].map((node) => cloneNodeData(node));

            rotated[0] = cloneNodeData(rotated[0], {
                nodetype: 'Move' as Babelfont.NodeType,
                smooth: false
            });
            ensureNodeId(rotated[0]);
            const duplicatedBoundaryNode = cloneNodeData(nodeArray[nodeIndex], {
                id: generateStableId(),
                smooth: false
            });
            ensureNodeId(duplicatedBoundaryNode);
            rotated.push(duplicatedBoundaryNode);

            this._commitNodes(oldNodes, rotated, {
                oldClosed,
                nextClosed: false
            });
            return true;
        });
    }

    _splitOpenPathAtNode(nodeIndex: number): Babelfont.Path | null {
        return this.withDrawingFingerprintChangeEvent(() => {
            assertModelMutationAllowed();
            if (this.closed) {
                return null;
            }

            const nodeArray = this.getMutableNodeArray();
            const splitNodes = splitOpenPathNodeArray(nodeArray, nodeIndex);
            if (!splitNodes) {
                return null;
            }

            const oldNodes = nodeArray.map((node) => cloneNodeData(node));
            this._commitNodes(oldNodes, splitNodes.firstNodes);

            return {
                nodes: splitNodes.secondNodes,
                closed: false
            };
        });
    }

    _setStartNode(nodeIndex: number): boolean {
        return this.withDrawingFingerprintChangeEvent(() => {
            assertModelMutationAllowed();
            if (!this.closed) {
                return false;
            }

            const nodeArray = this.getMutableNodeArray();
            if (nodeArray.length < 2) {
                return false;
            }

            const targetNode = nodeArray[nodeIndex];
            if (
                !targetNode ||
                nodeIndex <= 0 ||
                isOffCurveNodeType(targetNode.nodetype)
            ) {
                return false;
            }

            const oldNodes = nodeArray.map((node) => cloneNodeData(node));

            // Rotate the existing node objects (preserving ids)
            const rotated = [
                ...nodeArray.slice(nodeIndex),
                ...nodeArray.slice(0, nodeIndex)
            ];
            const nextNodes = normalizePathNodeArray(rotated, true);

            this._commitNodes(oldNodes, nextNodes);

            return true;
        });
    }

    _reverseDirection(): boolean {
        return this.withDrawingFingerprintChangeEvent(() => {
            assertModelMutationAllowed();
            const nodeArray = this.getMutableNodeArray();
            if (nodeArray.length < 2) {
                return false;
            }

            const oldNodes = nodeArray.map((node) => cloneNodeData(node));

            const descriptors = buildPathSegmentDescriptors({
                nodes: nodeArray,
                closed: this.closed
            });
            if (!descriptors.length) {
                return false;
            }

            const reverseControlNodes = (descriptor: PathSegmentDescriptor) =>
                descriptor.controlNodeIndices
                    .slice()
                    .reverse()
                    .map((controlNodeIndex) =>
                        cloneNodeData(nodeArray[controlNodeIndex], {
                            nodetype: 'OffCurve' as Babelfont.NodeType
                        })
                    );

            const nextNodes: Babelfont.Node[] = [];

            if (this.closed) {
                const startDescriptorIndex = descriptors.findIndex(
                    (descriptor) => descriptor.endNodeIndex === 0
                );
                if (startDescriptorIndex < 0) {
                    return false;
                }

                const orderedDescriptors = Array.from(
                    { length: descriptors.length },
                    (_value, offset) =>
                        descriptors[
                            (startDescriptorIndex -
                                offset +
                                descriptors.length) %
                                descriptors.length
                        ]
                );

                nextNodes.push(cloneNodeData(nodeArray[0]));

                orderedDescriptors.forEach((descriptor, descriptorIndex) => {
                    nextNodes.push(...reverseControlNodes(descriptor));

                    if (descriptorIndex < orderedDescriptors.length - 1) {
                        nextNodes.push(
                            cloneNodeData(nodeArray[descriptor.startNodeIndex])
                        );
                    }
                });
            } else {
                const orderedDescriptors = descriptors.slice().reverse();
                const firstDescriptor = orderedDescriptors[0];

                nextNodes.push(
                    cloneNodeData(nodeArray[firstDescriptor.endNodeIndex], {
                        nodetype: 'Move' as Babelfont.NodeType,
                        smooth: false
                    })
                );

                for (const descriptor of orderedDescriptors) {
                    nextNodes.push(...reverseControlNodes(descriptor));
                    nextNodes.push(
                        cloneNodeData(nodeArray[descriptor.startNodeIndex])
                    );
                }
            }

            const normalizedNodes = normalizePathNodeArray(
                nextNodes,
                this.closed
            );
            if (!this.closed && normalizedNodes.length) {
                normalizedNodes[0] = cloneNodeData(normalizedNodes[0], {
                    nodetype: 'Move' as Babelfont.NodeType,
                    smooth: false
                });
            }

            this._commitNodes(oldNodes, normalizedNodes);

            return true;
        });
    }

    _convertLineSegmentToCurve(segmentId: number): boolean {
        return this.withDrawingFingerprintChangeEvent(() => {
            assertModelMutationAllowed();
            const nodeArray = this.getMutableNodeArray();
            const descriptors = buildPathSegmentDescriptors({
                nodes: nodeArray,
                closed: this.closed
            });
            const descriptor = descriptors.find(
                (candidate) => candidate.segmentId === segmentId
            );

            if (!descriptor || descriptor.type !== 'line') {
                return false;
            }

            const nextNodes = buildLineCurvedSegmentNodeArray(
                nodeArray,
                descriptor,
                this.closed
            );

            if (!nextNodes) {
                return false;
            }

            const oldNodes = nodeArray.map((node) => cloneNodeData(node));
            this._commitNodes(oldNodes, nextNodes);
            return true;
        });
    }

    _canSlideSmoothOnCurve(nodeIndex: number): boolean {
        const nodeArray = this.getMutableNodeArray();
        const targetNode = nodeArray[nodeIndex];

        if (
            !targetNode ||
            isOffCurveNodeType(targetNode.nodetype) ||
            targetNode.nodetype === 'Move' ||
            !targetNode.smooth
        ) {
            return false;
        }

        const descriptors = buildPathSegmentDescriptors({
            nodes: nodeArray,
            closed: this.closed
        });
        const { leftDescriptor, rightDescriptor } = getAdjacentPathDescriptors(
            descriptors,
            nodeIndex
        );

        return (
            isCurveSegmentDescriptor(leftDescriptor) &&
            isCurveSegmentDescriptor(rightDescriptor)
        );
    }

    private _applySmoothPointSlideMutation(
        buildMutation: (nodeArray: Babelfont.Node[]) => {
            nodes: Babelfont.Node[];
            insertedNodeIndex: number;
            t: number;
        } | null
    ): { insertedNodeIndex: number; changed: boolean; t: number } | null {
        return this.withDrawingFingerprintChangeEvent(() => {
            assertModelMutationAllowed();
            const nodeArray = this.getMutableNodeArray();
            const oldNodes = nodeArray.map((node) => cloneNodeData(node));
            const mutation = buildMutation(nodeArray);

            if (!mutation) {
                return null;
            }

            const changed = !areNodeArraysEqual(oldNodes, mutation.nodes);
            if (!changed) {
                return {
                    insertedNodeIndex: mutation.insertedNodeIndex,
                    changed: false,
                    t: mutation.t
                };
            }

            this._commitNodes(oldNodes, mutation.nodes);
            return {
                insertedNodeIndex: mutation.insertedNodeIndex,
                changed: true,
                t: mutation.t
            };
        });
    }

    _slideSmoothOnCurve(
        nodeIndex: number,
        targetPoint: { x: number; y: number }
    ): { insertedNodeIndex: number; changed: boolean; t: number } | null {
        return this._applySmoothPointSlideMutation((nodeArray) =>
            buildSmoothPointSlideMutation(
                nodeArray,
                nodeIndex,
                targetPoint,
                this.closed
            )
        );
    }

    _slideSmoothOnCurveAtT(
        nodeIndex: number,
        t: number
    ): { insertedNodeIndex: number; changed: boolean; t: number } | null {
        return this._applySmoothPointSlideMutation((nodeArray) =>
            buildSmoothPointSlideMutationAtT(
                nodeArray,
                nodeIndex,
                t,
                this.closed
            )
        );
    }

    /**
     * Delete a node and merge/adjust adjacent segments accordingly.
     * This is the reverse operation of _addPoint.
     * @param nodeIndex - Index of the node to delete
     * @returns true if deletion was successful, false otherwise
     */
    _deleteNode(nodeIndex: number): boolean {
        return this.withDrawingFingerprintChangeEvent(() => {
            assertModelMutationAllowed();
            const nodeArray = this.getMutableNodeArray();
            if (nodeIndex < 0 || nodeIndex >= nodeArray.length) {
                return false;
            }

            const oldNodes = nodeArray.map((node) => cloneNodeData(node));

            const mergedNodes = deleteNodeFromNodeArray(
                nodeArray,
                nodeIndex,
                this.closed
            );

            if (!mergedNodes) {
                return false;
            }

            this._commitNodes(oldNodes, mergedNodes);
            return true;
        });
    }

    _deleteNodes(nodeIndices: number[]): boolean {
        return this.withDrawingFingerprintChangeEvent(() => {
            assertModelMutationAllowed();
            const nodeArray = this.getMutableNodeArray();
            const validNodeIndices = [...new Set(nodeIndices)]
                .filter(
                    (nodeIndex) =>
                        Number.isInteger(nodeIndex) &&
                        nodeIndex >= 0 &&
                        nodeIndex < nodeArray.length
                )
                .sort((left, right) => right - left);

            if (!validNodeIndices.length) {
                return false;
            }

            const oldNodes = nodeArray.map((node) => cloneNodeData(node));
            let trackedNodes: BatchTrackedNode[] = nodeArray.map(
                (node, index) => ({
                    ...cloneNodeData(node),
                    __batchDeleteOrigins: [index]
                })
            );
            let changed = false;

            for (const originalIndex of validNodeIndices) {
                const currentIndex = trackedNodes.findIndex((node) =>
                    node.__batchDeleteOrigins?.includes(originalIndex)
                );

                if (currentIndex === -1) {
                    continue;
                }

                const nextNodes = deleteNodeFromNodeArray(
                    trackedNodes,
                    currentIndex,
                    this.closed
                ) as BatchTrackedNode[] | null;

                if (!nextNodes) {
                    continue;
                }

                trackedNodes = nextNodes;
                changed = true;
            }

            if (!changed) {
                return false;
            }

            const mergedNodes = stripBatchDeleteTracking(trackedNodes);
            this._commitNodes(oldNodes, mergedNodes);
            return true;
        });
    }

    get [Symbol.toStringTag](): string {
        return 'Path';
    }

    toString(): string {
        const closedStr = this.closed ? 'closed' : 'open';
        const nodeCount = this.getMutableNodeArray().length;
        return `<Path ${closedStr} ${nodeCount} nodes>`;
    }
}

/**
 * Component reference to another glyph
 */
function componentShapeResolver(
    sourceDrawing: Drawing | undefined,
    font?: Font,
    stationId?: string
): ComponentShapeResolver {
    return (component) => {
        const reference = component.reference;
        if (!reference) {
            return null;
        }
        if (!font) {
            return null;
        }
        const fontModel = font;
        const componentGlyph = fontModel.findGlyph(reference);
        if (!componentGlyph?.drawings?.length) {
            return null;
        }
        let drawing = sourceDrawing?.getMatchingDrawingOnGlyph(reference);
        if (!drawing && stationId) {
            drawing = componentGlyph.drawings.find(
                (candidate) => candidate.station?.master === stationId
            );
        }
        if (!drawing) {
            drawing = componentGlyph.drawings[0];
        }
        if (!drawing) {
            return null;
        }
        return {
            shapes: drawing.toJSON()?.shapes,
            resolve: componentShapeResolver(drawing, fontModel, stationId)
        };
    };
}

export class Component extends ArrayElementBase<ComponentData, Shape> {
    /** Stable identifier for CRDT addressing. Generated on load; preserved across edits. */
    get id(): string | undefined {
        return this.data.id;
    }

    getPathSegment(): (string | number)[] {
        // When wrapped by Shape.asComponent(), Shape already provides ['shapes', idx]
        if (this._parentObject instanceof Shape) return [];
        return ['shapes', this._index];
    }

    /** Whether this component is selected in the active outline editor. */
    get selected(): boolean {
        const shapeIndex = getPathIndex(this, 'shapes');
        if (shapeIndex === null) {
            return false;
        }
        return getSelectableObjectSelected(this, (outlineEditor) =>
            (outlineEditor.selectedComponents || []).includes(shapeIndex)
        );
    }

    set selected(value: boolean) {
        setSelectableObjectSelected(this, value);
    }

    get reference(): string {
        return this.data.reference;
    }

    set reference(value: string) {
        this._setDataProp('reference', value);
        // Invalidate reverse component index when component reference changes
        const shape = this.parent();
        const drawing = shape instanceof Shape ? shape.parent() : null;
        const glyph = drawing instanceof Drawing ? drawing.parent() : null;
        const font =
            glyph instanceof Glyph ? (glyph.parent() as Font | null) : null;
        if (
            font &&
            typeof font.invalidateReverseComponentIndex === 'function'
        ) {
            font.invalidateReverseComponentIndex();
        }
        if (drawing instanceof Drawing && drawing.isAutomaticAlignedDrawing()) {
            drawing.invalidateLayoutCache();
            drawing.rebuildAutomaticComposition();
            if (glyph instanceof Glyph && glyph.name) {
                font?.recomputeMetricsKeys(new Set([glyph.name]));
            }
        }
    }

    /**
     * Decomposed affine: `translation` [x, y], `scale` [x, y],
     * `rotation` (degrees), `skew` [x, y], `order` (`Glyphs` or
     * `RestOfTheWorld`).
     * @example
     * component.transform.translation = [10, 0]
     */
    get transform(): Babelfont.DecomposedAffine {
        return this._getLiveProp('transform');
    }

    set transform(value: Babelfont.DecomposedAffine) {
        this._setDataProp('transform', value);
    }

    /**
     * Variable-component location. Access axis tags as attributes
     * (`component.location.wght`).
     */
    get location(): DesignspaceLocation | undefined {
        return this._getLiveProp('location');
    }

    set location(value: DesignspaceLocation | undefined) {
        this._setDataProp('location', value);
    }

    /**
     * Glyphs attachment anchor name stored in format_specific.
     */
    get anchor(): string | undefined {
        const value =
            getModelFormatSpecific(this)?.[GLYPHS_COMPONENT_ANCHOR_KEY];
        return typeof value === 'string' ? value : undefined;
    }

    set anchor(value: string | undefined) {
        assertModelMutationAllowed();
        const trimmed = value?.trim();
        setFormatSpecificKey(
            this,
            GLYPHS_COMPONENT_ANCHOR_KEY,
            trimmed ? trimmed : undefined
        );
        getDrawingForSelectableObject(this)?.invalidateLayoutCache();
    }

    /**
     * Returns whether every component in the containing drawing explicitly opts
     * into Glyphs automatic alignment.
     */
    isAutomaticAligned(): boolean {
        const drawing = getDrawingForSelectableObject(this);
        return drawing
            ? drawing.isAutomaticAlignedDrawing()
            : hasExplicitAutomaticComponentAlignment(this);
    }

    /**
     * Whether this component explicitly opts into Glyphs automatic alignment.
     * Unlike isAutomaticAligned(), this is per-component metadata and does not
     * depend on the rest of its containing drawing.
     */
    get automaticAlignment(): boolean {
        return hasExplicitAutomaticComponentAlignment(this);
    }

    set automaticAlignment(value: boolean) {
        assertModelMutationAllowed();
        const nextValue = value ? 1 : -1;
        if (
            this.format_specific?.[GLYPHS_COMPONENT_ALIGNMENT_KEY] === nextValue
        ) {
            return;
        }
        this.format_specific = {
            ...(this.format_specific || {}),
            [GLYPHS_COMPONENT_ALIGNMENT_KEY]: nextValue
        };
        const drawing = getDrawingForSelectableObject(this);
        drawing?.invalidateLayoutCache();
        if (value) {
            drawing?.assignAutomaticCompositeKerningGroups();
        }
    }

    /**
     * Returns whether this component itself carries Glyphs' explicit manual
     * alignment metadata, independent of the drawing's effective state.
     */
    hasExplicitManualAlignment(): boolean {
        return hasExplicitManualComponentAlignment(this);
    }

    /**
     * Convert transform to affine matrix array [a, b, c, d, e, f]
     * Uses the proper DecomposedAffineTransform utility
     */
    toAffineArray(): number[] {
        return DecomposedAffineTransform.toAffine(
            this.transform || DecomposedAffineTransform.identity()
        );
    }

    get [Symbol.toStringTag](): string {
        return 'Component';
    }

    toString(): string {
        // Like the property panel: angles in degrees, defaults left out.
        const transform = this.transform;
        const parts = [`"${this.reference}"`];
        const pair = (
            values: [number, number],
            format: (n: number) => string
        ) => `(${format(values[0])}, ${format(values[1])})`;
        const translate = pair(
            transform?.translation ?? [0, 0],
            formatReprNumber
        );
        if (translate !== '(0, 0)') parts.push(`translate=${translate}`);
        const rotate = formatReprDegrees(transform?.rotation ?? 0);
        if (rotate !== '0°') parts.push(`rotate=${rotate}`);
        const scale = pair(transform?.scale ?? [1, 1], formatReprNumber);
        if (scale !== '(1, 1)') parts.push(`scale=${scale}`);
        const skew = pair(transform?.skew ?? [0, 0], formatReprDegrees);
        if (skew !== '(0°, 0°)') parts.push(`skew=${skew}`);
        return `<Component ${parts.join(' ')}>`;
    }

    /**
     * Replace this component with its recursively flattened outlines in place.
     * Nested components are expanded with accumulated transforms. Returns the
     * number of paths inserted, or `None` if the component is not on a drawing.
     * @example
     * count = component.decompose()
     */
    decompose(): number | null {
        assertModelMutationAllowed();
        // Component -> Shape -> Drawing
        const shape = this.parent() as Shape;
        const drawing = shape?.parent() as Drawing;
        if (!shape || !drawing) {
            return null;
        }

        const shapes = drawing.shapes;
        if (!shapes) {
            return null;
        }
        const index = shapes.findIndex((candidate) =>
            areSameModelObject(candidate, shape)
        );
        if (index < 0) {
            return null;
        }

        const pathShapes = this.getTransformedPaths()
            .filter(
                (path) => Array.isArray(path.nodes) && path.nodes.length > 0
            )
            .map((path) => flattenedPathToStoredShape(path));

        drawing.removeShape(index, { skipAutomaticRebuild: true });
        for (let pathOffset = 0; pathOffset < pathShapes.length; pathOffset++) {
            drawing.insertShapeAt(index + pathOffset, pathShapes[pathOffset]);
        }
        return pathShapes.length;
    }

    /**
     * Get all paths from this component with transforms applied recursively
     * Automatically determines the correct station by walking up the parent chain
     * @returns Array of transformed path data objects
     */
    getTransformedPaths(): Babelfont.Path[] {
        const shape = this.parent() as Shape;
        if (!shape) return [];

        const drawing = shape.parent() as Drawing;
        if (!drawing) return [];

        const glyph = drawing.parent() as Glyph;
        if (!glyph) return [];

        const font = glyph.parent() as Font;
        if (!font) return [];

        const componentGlyph = font.findGlyph(this.reference);
        if (!componentGlyph || !componentGlyph.drawings) return [];

        const componentDrawing =
            drawing.getMatchingDrawingOnGlyph(this.reference) ??
            componentGlyph.drawings[0];
        if (!componentDrawing) return [];

        return flattenShapesToPaths(
            componentDrawing.toJSON()?.shapes,
            normalizeAffineTransform(
                this.transform || DecomposedAffineTransform.identity()
            ),
            {
                resolveComponentShapes: componentShapeResolver(
                    componentDrawing,
                    font
                )
            }
        );
    }
}

/**
 * Anchor point in a drawing
 */
export class Anchor extends ArrayElementBase<AnchorData, Drawing> {
    /** Stable identifier for CRDT addressing. Generated on load; preserved across edits. */
    get id(): string | undefined {
        return this.data.id;
    }

    getPathSegment(): (string | number)[] {
        return ['anchors', this._index];
    }

    /** Whether this anchor is selected in the active outline editor. */
    get selected(): boolean {
        const anchorIndex = getPathIndex(this, 'anchors');
        if (anchorIndex === null) {
            return false;
        }
        return getSelectableObjectSelected(this, (outlineEditor) =>
            (outlineEditor.selectedAnchors || []).includes(anchorIndex)
        );
    }

    set selected(value: boolean) {
        setSelectableObjectSelected(this, value);
    }

    get x(): number {
        return this.data.x;
    }

    set x(value: number) {
        const drawing = getDrawingForSelectableObject(this);
        if (drawing && canUseDirectRustCascade(this)) {
            const addr = (
                drawing as unknown as {
                    _getRustDocAddress?: () => {
                        handle: number;
                        glyphIdx: number;
                        layerIdx: number;
                    } | null;
                }
            )._getRustDocAddress?.();
            if (addr) {
                const mutated = runRustMoveAnchorAndCascade(
                    addr.handle,
                    addr.glyphIdx,
                    addr.layerIdx,
                    this._index,
                    value,
                    this.y,
                    0
                );
                if (mutated) {
                    drawing.invalidateLayoutCache();
                    const font = drawing.parent()?.parent() as Font | null;
                    for (const name of mutated) {
                        const g = font?.findGlyph(name);
                        if (g) {
                            for (const d of g.drawings || []) {
                                d.invalidateLayoutCache();
                            }
                        }
                    }
                    return;
                }
            }
        }
        this._setDataProp('x', value);
        drawing?.invalidateLayoutCache();
    }

    get y(): number {
        return this.data.y;
    }

    set y(value: number) {
        const drawing = getDrawingForSelectableObject(this);
        if (drawing && canUseDirectRustCascade(this)) {
            const addr = (
                drawing as unknown as {
                    _getRustDocAddress?: () => {
                        handle: number;
                        glyphIdx: number;
                        layerIdx: number;
                    } | null;
                }
            )._getRustDocAddress?.();
            if (addr) {
                const mutated = runRustMoveAnchorAndCascade(
                    addr.handle,
                    addr.glyphIdx,
                    addr.layerIdx,
                    this._index,
                    this.x,
                    value,
                    0
                );
                if (mutated) {
                    drawing.invalidateLayoutCache();
                    const font = drawing.parent()?.parent() as Font | null;
                    for (const name of mutated) {
                        const g = font?.findGlyph(name);
                        if (g) {
                            for (const d of g.drawings || []) {
                                d.invalidateLayoutCache();
                            }
                        }
                    }
                    return;
                }
            }
        }
        this._setDataProp('y', value);
        drawing?.invalidateLayoutCache();
    }

    get name(): string | undefined {
        return this.data.name;
    }

    set name(value: string | undefined) {
        this._setDataProp('name', value);
        const drawing = getDrawingForSelectableObject(this);
        drawing?.invalidateLayoutCache();
        if (canUseDirectRustCascade(this)) {
            recomputeMetricsKeysForSelectableObject(this);
        }
    }

    get [Symbol.toStringTag](): string {
        return 'Anchor';
    }

    toString(): string {
        const name = this.name ? ` "${this.name}"` : '';
        return `<Anchor${name} (${formatReprNumber(this.x)}, ${formatReprNumber(this.y)})>`;
    }
}

/**
 * Guideline in a drawing or station
 */
function addGuideToOwner(
    owner: Drawing | Station,
    data: { guides?: Babelfont.Guide[] },
    invalidateWrappers: () => void,
    pos: Babelfont.Position,
    name?: string,
    color?: Babelfont.Color
): Guide {
    assertModelMutationAllowed();
    const hadGuides = Array.isArray(data.guides);
    if (!data.guides) {
        data.guides = [];
    }
    const guideData: Babelfont.Guide = { id: generateStableId(), pos };
    if (name !== undefined) {
        guideData.name = name;
    }
    if (color !== undefined) {
        guideData.color = color;
    }
    data.guides.push(guideData);
    invalidateWrappers();
    const index = data.guides.length - 1;
    try {
        recordAddAndMarkDirty(
            [...owner.getPath(), 'guides', index],
            guideData,
            owner
        );
    } catch (error) {
        data.guides.splice(index, 1);
        if (!hadGuides) {
            delete data.guides;
        }
        invalidateWrappers();
        throw error;
    }
    return new Guide(data.guides, index, owner);
}

function getGuidesForOwner(
    owner: Drawing | Station,
    rawGuides: Babelfont.Guide[] | undefined,
    cached: Guide[] | null,
    setCached: (wrappers: Guide[]) => void,
    readOnlyMessage: string
): Guide[] | undefined {
    if (!rawGuides) return undefined;
    let wrappers = cached;
    if (
        !wrappers ||
        wrappers.length !== rawGuides.length ||
        (wrappers.length > 0 && !wrappers[0].isBoundToArray(rawGuides))
    ) {
        wrappers = rawGuides.map(
            (_: Unsafe, i: number) => new Guide(rawGuides, i, owner)
        );
        setCached(wrappers);
    }
    return getReadOnlyCollectionValue(wrappers, readOnlyMessage);
}

function removeGuideFromOwner(
    owner: Drawing | Station,
    data: { guides?: Babelfont.Guide[] },
    invalidateWrappers: () => void,
    index: number
): void {
    assertModelMutationAllowed();
    if (!data.guides) {
        return;
    }
    if (index < 0 || index >= data.guides.length) {
        return;
    }
    const [removedGuide] = data.guides.splice(index, 1);
    if (removedGuide === undefined) {
        return;
    }
    invalidateWrappers();
    try {
        recordRemoveAndMarkDirty(
            [...owner.getPath(), 'guides', index],
            removedGuide,
            owner
        );
    } catch (error) {
        data.guides.splice(index, 0, removedGuide);
        invalidateWrappers();
        throw error;
    }
}

export class Guide extends ArrayElementBase<GuideData, Drawing | Station> {
    /** Stable identifier for CRDT addressing. Generated on load; preserved across edits. */
    get id(): string | undefined {
        return this.data.id;
    }

    getPathSegment(): (string | number)[] {
        return ['guides', this._index];
    }

    /** Whether this guide is selected in the active outline editor. */
    get selected(): boolean {
        const outlineEditor = getOutlineEditorSelectionController();
        const guideIndex = getPathIndex(this, 'guides');
        const parent = this.parent();
        if (!outlineEditor || guideIndex === null) {
            return false;
        }

        const selectedGuide = outlineEditor.selectedGuideHandle;
        if (!selectedGuide) {
            return false;
        }

        if (parent instanceof Drawing) {
            return (
                selectedGuide.scope === 'drawing' &&
                selectedGuide.index === guideIndex &&
                isDrawingActiveInOutlineEditor(parent, outlineEditor)
            );
        }

        if (parent instanceof Station) {
            return (
                selectedGuide.scope === 'station' &&
                selectedGuide.index === guideIndex &&
                isStationActiveInOutlineEditor(parent, outlineEditor)
            );
        }

        return false;
    }

    set selected(value: boolean) {
        assertModelMutationAllowed();
        const outlineEditor = getOutlineEditorSelectionController();
        const guideIndex = getPathIndex(this, 'guides');
        const parent = this.parent();

        if (guideIndex === null) {
            return;
        }

        if (!value) {
            if (this.selected && outlineEditor) {
                outlineEditor.selectedGuideHandle = null;
                refreshOutlineEditorSelectionUi(outlineEditor);
            }
            return;
        }

        if (!outlineEditor) {
            throw new Error(
                'Cannot update UI selection while outline editing is inactive.'
            );
        }

        let scope: 'drawing' | 'station' | null = null;
        if (parent instanceof Drawing) {
            if (!isDrawingActiveInOutlineEditor(parent, outlineEditor)) {
                throw new Error(
                    'Cannot update selection on a drawing that is not the active outline-editor drawing.'
                );
            }
            scope = 'drawing';
        } else if (parent instanceof Station) {
            if (!isStationActiveInOutlineEditor(parent, outlineEditor)) {
                throw new Error(
                    'Cannot update selection on a station guide that is not active in the outline editor.'
                );
            }
            scope = 'station';
        }

        if (scope) {
            outlineEditor.selectedPoints = [];
            outlineEditor.selectedAnchors = [];
            outlineEditor.selectedComponents = [];
            outlineEditor.selectedSidebearingHandle = null;
            outlineEditor.selectedGuideHandle = {
                scope,
                index: guideIndex
            };
            refreshOutlineEditorSelectionUi(outlineEditor);
        }
    }

    /**
     * Guide position: `x`, `y`, optional `angle` in degrees.
     * @example
     * guide.pos.y = 700
     */
    get pos(): Babelfont.Position {
        return this._getLiveProp('pos');
    }

    set pos(value: Babelfont.Position) {
        this._setDataProp('pos', value);
    }

    get name(): string | undefined {
        return this.data.name;
    }

    set name(value: string | undefined) {
        this._setDataProp('name', value);
        const drawing = getDrawingForSelectableObject(this);
        drawing?.invalidateLayoutCache();
        if (
            suppressModelRecordingDepth > 0 ||
            !isModelTrackChangesEnabled(this)
        ) {
            recomputeMetricsKeysForSelectableObject(this);
        }
    }

    /**
     * RGBA color channels `r`, `g`, `b`, `a`.
     */
    get color(): Babelfont.Color | undefined {
        return this._getLiveProp('color');
    }

    set color(value: Babelfont.Color | undefined) {
        this._setDataProp('color', value);
    }

    get [Symbol.toStringTag](): string {
        return 'Guide';
    }

    toString(): string {
        const name = this.name ? ` "${this.name}"` : '';
        const { x = 0, y = 0, angle = 0 } = this.pos;
        const angleText =
            formatReprNumber(angle) !== '0'
                ? ` angle=${formatReprNumber(angle)}°`
                : '';
        return `<Guide${name} (${formatReprNumber(x)}, ${formatReprNumber(y)})${angleText}>`;
    }
}

/**
 * Shape wrapper that can contain either a Component or a Path
 */
export class Shape extends ArrayElementBase {
    getPathSegment(): (string | number)[] {
        return ['shapes', this._index];
    }

    /**
     * Check if this shape is a component
     */
    isComponent(): boolean {
        // Handle both nested {Component: {...}} and flat {reference: ...} formats
        return 'Component' in this.data || 'reference' in this.data;
    }

    /**
     * Check if this shape is a path
     */
    isPath(): boolean {
        // Handle both nested {Path: {...}} and flat {nodes: ...} formats
        return 'Path' in this.data || 'nodes' in this.data;
    }

    private _wrapAsShapeKind<T>(
        kind: 'Component' | 'Path',
        isKind: boolean,
        Ctor: new (array: Unsafe, index: number, parent: Shape) => T
    ): T {
        if (!isKind) {
            throw new Error(`Shape is not a ${kind}`);
        }
        // Handle both nested {Component/Path: {...}} and flat formats
        const shapeData = kind in this.data ? this.data[kind] : this.data;
        // Create a fake array with single element to satisfy Component/Path constructor
        const fakeArray = [shapeData];
        Object.defineProperty(fakeArray, '0', {
            get: () => (kind in this.data ? this.data[kind] : this.data),
            set: (value) => {
                assertModelMutationAllowed();
                if (kind in this.data) {
                    this.data[kind] = value;
                } else {
                    // Update the entire shape data for flat format
                    Object.assign(this.data, value);
                }
            }
        });
        return new Ctor(fakeArray as Unsafe, 0, this);
    }

    /**
     * Get as Component (throws if not a component)
     */
    asComponent(): Component {
        return this._wrapAsShapeKind(
            'Component',
            this.isComponent(),
            Component
        );
    }

    /**
     * Get as Path (throws if not a path)
     */
    asPath(): Path {
        return this._wrapAsShapeKind('Path', this.isPath(), Path);
    }

    get [Symbol.toStringTag](): string {
        return 'Shape';
    }

    toString(): string {
        if (this.isComponent()) {
            return `<Shape:${this.asComponent().toString()}>`;
        } else if (this.isPath()) {
            return `<Shape:${this.asPath().toString()}>`;
        }
        return '<Shape>';
    }
}

/**
 * Automatic composition layout cache keyed by raw `Babelfont.Layer` object so
 * invalidation works across fresh `Drawing` wrapper instances without allocating
 * wrappers during `Font.invalidateLayoutCachesForGlyphs`.
 */
const drawingLayoutCache = new WeakMap<
    object,
    AutomaticCompositionLayout | null
>();

/**
 * A glyph’s drawing at a station, or a free drawing at a location of its own
 */
export class Drawing extends ArrayElementBase {
    private _shapeWrappers: Shape[] | null = null;
    private _pathWrappersReadOnly: Path[] | null = null;
    private _pathWrappersDocRev: number = -1;
    private _anchorWrappers: Anchor[] | null = null;
    private _guideWrappers: Guide[] | null = null;
    private _virtualBackgroundOwner: Drawing | null = null;

    /** @internal Fast O(1) RustDoc address if this Drawing is backed by RustDocStore. */
    _getRustDocAddress(): {
        handle: number;
        glyphIdx: number;
        layerIdx: number;
    } | null {
        const glyph = this._parentObject;
        if (!(glyph instanceof Glyph)) return null;
        const font = glyph.parent() as Font | null;
        const handle = font?.docHandle;
        if (typeof handle !== 'number' || handle <= 0) return null;
        if (getRustDocHandle(this._parent) !== handle) return null;
        const pPath = getRustDocPath(this._parent);
        if (
            !pPath ||
            pPath.length !== 3 ||
            pPath[0] !== 'glyphs' ||
            typeof pPath[1] !== 'number' ||
            pPath[2] !== 'layers'
        ) {
            return null;
        }
        return { handle, glyphIdx: pPath[1], layerIdx: this._index };
    }

    /**
     * Resting / Yjs / editor representation of this drawing.
     *
     * Automatic `=+/-=` offsets stay logical here: component translates are
     * unoffset and width already includes the adjustments. Never bake offsets
     * into this view — that double-applies after Yjs round-trips. Use
     * {@link toCompileJSON} at the Rust/compile/export/preview boundary.
     */
    toJSON(): Unsafe {
        const data = super.toJSON() as Unsafe;
        // A whole drawing always carries its shapes. Babelfont JSON leaves an
        // empty `shapes` list out (`skip_serializing_if = "Vec::is_empty"`), so
        // an absent key means a drawing without shapes, never unknown shapes;
        // anything else that isn’t a list is corrupt and is refused.
        if (data && typeof data === 'object' && !Array.isArray(data.shapes)) {
            if (data.shapes !== undefined) {
                throw new Error(
                    `Drawing “${String(data.id)}” has shapes that aren’t a list; its stored data is corrupt.`
                );
            }
            return { ...data, shapes: [] } as Unsafe;
        }
        return data;
    }

    /**
     * Compile-facing serialization: applies automatic `=+/-=` left offsets to
     * component translates so fontc / worker preview see physical ink and
     * advance. Must not be written back into the resting model or Yjs.
     */
    toCompileJSON(): Unsafe {
        const data = this.toJSON();
        if (!this.isAutomaticAlignedDrawing()) {
            return data;
        }

        const leftAdjustment = this.getAutomaticSidebearingAdjustment('left');
        const rightAdjustment = this.getAutomaticSidebearingAdjustment('right');
        if (!leftAdjustment && !rightAdjustment) {
            return data;
        }

        const layout = this.getAutomaticCompositionLayout();
        if (!layout) {
            return data;
        }

        const drawingData = cloneForHistory(data);
        const shapes = (drawingData.shapes || []) as Unsafe[];
        const components = this.components;

        for (let index = 0; index < components.length; index++) {
            const placement = layout.placements[index];
            const shape = shapes[index];
            if (!placement || !shape) {
                continue;
            }

            const shapeData = (
                'Component' in shape ? shape.Component : shape
            ) as Unsafe;
            if (!shapeData || !('reference' in shapeData)) {
                continue;
            }

            const translationX = roundMetricValue(
                placement.translationX + leftAdjustment
            );
            const translationY = roundMetricValue(placement.translationY);
            const currentTransform = shapeData.transform;
            if (Array.isArray(currentTransform)) {
                const affine = Array.from(
                    DecomposedAffineTransform.toAffine(
                        getAutomaticComponentTransform(components[index])
                    )
                );
                affine[4] = translationX;
                affine[5] = translationY;
                shapeData.transform = affine;
            } else {
                shapeData.transform = {
                    ...getAutomaticComponentTransform(components[index]),
                    translation: [translationX, translationY]
                };
            }
        }

        drawingData.width = this.getAutomaticCompositionDerivedWidth(layout);
        return drawingData;
    }

    /**
     * Force shape wrapper rebuild on next access.
     * Call after replacing `data.shapes` externally so that
     * setDirectSidebearing operates on the current shapes array.
     */
    invalidateShapeCache(): void {
        this._shapeWrappers = null;
    }

    invalidateContentCaches(): void {
        this._shapeWrappers = null;
        this._anchorWrappers = null;
        this._guideWrappers = null;
        if (this.data && typeof this.data === 'object') {
            drawingLayoutCache.delete(this.data as object);
        }
    }

    /**
     * Invalidate only the automatic composition layout cache.
     * Cheaper than full invalidateContentCaches() when only
     * anchor/composition state has changed (not shapes/guides).
     */
    invalidateLayoutCache(): void {
        if (this.data && typeof this.data === 'object') {
            drawingLayoutCache.delete(this.data as object);
        }
    }

    getAutomaticCompositionSourceCacheKey(): object {
        return this.data as object;
    }

    /**
     * Bulk-sync mutable properties from the outline editor's working
     * copy into this drawing's model data. Skips the expensive toJSON()
     * round-trip and layout recomputation that would otherwise occur
     * for automatic-aligned drawings.
     *
     * Must be called inside withSuppressedModelRecording so that the
     * individual property mutations don't trigger recordAndMarkDirty.
     */
    syncFromEditorDrawingData(drawingData: {
        width: number;
        height?: number;
        vertWidth?: number;
        shapes?: Unsafe[];
        anchors?: Unsafe[];
        guides?: Unsafe[];
        format_specific?: Record<string, Unsafe>;
    }): void {
        assertModelMutationAllowed();
        const sanitized = toRestingDrawingJson(drawingData, {
            existing: this.data,
            mode: 'delta',
            allowWrapped: true,
            context: 'model writeback'
        });
        if (typeof sanitized.width === 'number') {
            this.data.width = sanitized.width;
        }
        if (sanitized.height !== undefined) {
            this.data.height = sanitized.height;
        }
        if (sanitized.vertWidth !== undefined) {
            this.data.vertWidth = sanitized.vertWidth;
        }
        if (sanitized.shapes !== undefined) {
            this.data.shapes = sanitized.shapes;
        }
        if (sanitized.anchors !== undefined) {
            this.data.anchors = sanitized.anchors;
        }
        if (sanitized.guides !== undefined) {
            this.data.guides = sanitized.guides;
        }
        if (sanitized.format_specific !== undefined) {
            this.data.format_specific = sanitized.format_specific;
        }
        this.invalidateContentCaches();
    }

    private withFingerprintChangeEvent<T>(fn: () => T): T {
        const previousFingerprint = this.fingerprint;
        const result = fn();
        dispatchDrawingFingerprintChanged(this, previousFingerprint);
        // Invalidate reverse component index on any structural shape change
        const glyph = this.parent();
        const font =
            glyph instanceof Glyph ? (glyph.parent() as Font | null) : null;
        if (
            font &&
            typeof font.invalidateReverseComponentIndex === 'function'
        ) {
            font.invalidateReverseComponentIndex();
        }
        return result;
    }

    private getSelectionSnapshotFromOutlineEditor(
        outlineEditor: OutlineEditorSelectionController
    ): SelectableDrawingObject[] {
        if (!isDrawingActiveInOutlineEditor(this, outlineEditor)) {
            return [];
        }

        const selection: SelectableDrawingObject[] = [];
        const shapes = this.shapes || [];
        const anchors = this.anchors || [];
        const guides = this.guides || [];

        for (const point of outlineEditor.selectedPoints || []) {
            const shape = shapes[point.contourIndex];
            if (!shape?.isPath()) {
                continue;
            }

            const node = shape.asPath().nodes[point.nodeIndex];
            if (node) {
                selection.push(node);
            }
        }

        for (const anchorIndex of outlineEditor.selectedAnchors || []) {
            const anchor = anchors[anchorIndex];
            if (anchor) {
                selection.push(anchor);
            }
        }

        for (const componentIndex of outlineEditor.selectedComponents || []) {
            const shape = shapes[componentIndex];
            if (shape?.isComponent()) {
                selection.push(shape.asComponent());
            }
        }

        if (outlineEditor.selectedGuideHandle?.scope === 'drawing') {
            const guide = guides[outlineEditor.selectedGuideHandle.index];
            if (guide) {
                selection.push(guide);
            }
        }

        return selection;
    }

    private normalizeSelectionInput(
        value:
            | SelectableDrawingObject
            | SelectableDrawingObject[]
            | null
            | undefined
    ): SelectableDrawingObject[] {
        const normalized =
            value === null || value === undefined
                ? []
                : Array.isArray(value)
                  ? value
                  : [value];

        const dedupedSelection: SelectableDrawingObject[] = [];
        const seenPaths = new Set<string>();

        for (const item of normalized) {
            if (
                !(item instanceof Node) &&
                !(item instanceof Anchor) &&
                !(item instanceof Component) &&
                !(item instanceof Guide)
            ) {
                throw new Error(
                    'Drawing.selection only accepts nodes, anchors, components, and drawing guides.'
                );
            }

            const objectDrawing = getDrawingForSelectableObject(item);
            if (!objectDrawing || !areSameModelObject(objectDrawing, this)) {
                throw new Error(
                    'Drawing.selection can only contain objects that belong to this drawing.'
                );
            }

            if (item instanceof Guide && !(item.parent() instanceof Drawing)) {
                throw new Error(
                    'Drawing.selection only accepts drawing guides, not station guides.'
                );
            }

            const objectPath = item.getPath().join('/');
            if (seenPaths.has(objectPath)) {
                continue;
            }

            seenPaths.add(objectPath);
            dedupedSelection.push(item);
        }

        const guideCount = dedupedSelection.filter(
            (item) => item instanceof Guide
        ).length;
        if (guideCount > 1) {
            throw new Error('Drawing.selection can contain at most one guide.');
        }

        if (guideCount === 1 && dedupedSelection.length > 1) {
            throw new Error(
                'Guide selection cannot be combined with nodes, anchors, or components.'
            );
        }

        return dedupedSelection;
    }

    private applySelectionToOutlineEditor(
        selection: SelectableDrawingObject[]
    ): void {
        const outlineEditor = assertOutlineEditorSelectionMutationAllowed(
            this,
            getOutlineEditorSelectionController(),
            selection
        );

        if (!outlineEditor) {
            return;
        }

        const selectedPoints: OutlineEditorSelectionPoint[] = [];
        const selectedAnchors: number[] = [];
        const selectedComponents: number[] = [];
        let selectedGuideHandle: OutlineEditorGuideHandle | null = null;

        for (const item of selection) {
            if (item instanceof Node) {
                const contourIndex = getPathIndex(item, 'shapes');
                const nodeIndex = getPathIndex(item, 'nodes');
                if (contourIndex === null || nodeIndex === null) {
                    continue;
                }

                selectedPoints.push({ contourIndex, nodeIndex });
                continue;
            }

            if (item instanceof Anchor) {
                const anchorIndex = getPathIndex(item, 'anchors');
                if (anchorIndex !== null) {
                    selectedAnchors.push(anchorIndex);
                }
                continue;
            }

            if (item instanceof Component) {
                const componentIndex = getPathIndex(item, 'shapes');
                if (componentIndex !== null) {
                    selectedComponents.push(componentIndex);
                }
                continue;
            }

            if (item instanceof Guide) {
                const guideIndex = getPathIndex(item, 'guides');
                if (guideIndex !== null) {
                    selectedGuideHandle = {
                        scope: 'drawing',
                        index: guideIndex
                    };
                }
            }
        }

        outlineEditor.selectedPoints = selectedPoints;
        outlineEditor.selectedAnchors = selectedAnchors;
        outlineEditor.selectedComponents = selectedComponents;
        outlineEditor.selectedGuideHandle = selectedGuideHandle;
        outlineEditor.selectedSidebearingHandle = null;
        refreshOutlineEditorSelectionUi(outlineEditor);
    }

    _getSelectionSnapshotForPython(): SelectableDrawingObject[] {
        const outlineEditor = getOutlineEditorSelectionController();
        return outlineEditor
            ? this.getSelectionSnapshotFromOutlineEditor(outlineEditor)
            : [];
    }

    _setSelectionFromPython(
        value:
            | SelectableDrawingObject
            | SelectableDrawingObject[]
            | null
            | undefined
    ): void {
        this.applySelectionToOutlineEditor(this.normalizeSelectionInput(value));
    }

    private getFont(): Font | undefined {
        const glyph = this.parent() as Glyph;
        return glyph?.parent() as Font | undefined;
    }

    private getGlyphName(): string | null {
        return (this.parent() as Glyph | undefined)?.name || null;
    }

    private getLocalSidebearingKey(side: SidebearingSide): string | undefined {
        return normalizeMetricsKeyValue(
            getModelFormatSpecific(this)?.[
                getDrawingMetricFormatSpecificKey(side)
            ] as string | undefined
        );
    }

    private setLocalSidebearingKey(
        side: SidebearingSide,
        value: string | undefined
    ): void {
        // The metrics-key dependency graph is cached; any key write invalidates it.
        this.getFont()?.invalidateMetricsKeyDependencyEntries?.();
        setFormatSpecificKey(
            this,
            getDrawingMetricFormatSpecificKey(side),
            value
        );
    }

    private hasLocalSidebearingKey(side: SidebearingSide): boolean {
        return this.getLocalSidebearingKey(side) !== undefined;
    }

    private getEffectiveSidebearingKey(
        side: SidebearingSide
    ): string | undefined {
        return (
            this.getLocalSidebearingKey(side) ??
            this.getGlobalSidebearingKey(side)
        );
    }

    clearEffectiveSidebearingKey(side: SidebearingSide): void {
        if (this.hasLocalSidebearingKey(side)) {
            this.setLocalSidebearingKey(side, undefined);
            return;
        }

        const glyph = this.parent() as Glyph;
        if (!glyph) {
            return;
        }

        if (side === 'left') {
            glyph.leftMetricsKey = undefined;
        } else {
            glyph.rightMetricsKey = undefined;
        }
    }

    private setEffectiveSidebearingKey(
        side: SidebearingSide,
        value: string | undefined,
        forceLocal = false
    ): void {
        const normalizedValue = normalizeMetricsKeyValue(value);
        const glyph = this.parent() as Glyph;

        if (forceLocal) {
            this.setLocalSidebearingKey(side, normalizedValue);
            return;
        }

        if (this.hasLocalSidebearingKey(side)) {
            this.setLocalSidebearingKey(side, undefined);
        }

        if (!glyph) {
            return;
        }

        if (side === 'left') {
            glyph.leftMetricsKey = normalizedValue;
        } else {
            glyph.rightMetricsKey = normalizedValue;
        }
    }

    private getDirectSidebearing(side: SidebearingSide): number {
        if (side === 'left') {
            const bbox = this.getBoundingBox(false);
            if (!bbox) {
                return 0;
            }
            return roundMetricValue(bbox.minX);
        }

        const bbox = this.getBoundingBox(false);
        if (!bbox) {
            return roundMetricValue(this.width);
        }
        return roundMetricValue(this.width - bbox.maxX);
    }

    setDirectSidebearing(side: SidebearingSide, value: number): void {
        assertModelMutationAllowed();
        assertFiniteDrawingMetric(side, value);
        if (side === 'left') {
            const currentLsb = this.getDirectSidebearing('left');
            const currentRsb = this.getDirectSidebearing('right');
            const offset = value - currentLsb;

            if (offset === 0) {
                return;
            }

            const drawingData = this.data;
            const hadShapes = Object.prototype.hasOwnProperty.call(
                drawingData,
                'shapes'
            );
            const hadAnchors = Object.prototype.hasOwnProperty.call(
                drawingData,
                'anchors'
            );
            const oldShapes = cloneForHistory(drawingData.shapes || []);
            const oldAnchors = cloneForHistory(drawingData.anchors || []);
            const oldWidth = drawingData.width;
            const background =
                !this.is_background && this.background_drawing_id
                    ? (this.parent() as Glyph | null)?.findDrawingById(
                          this.background_drawing_id
                      )
                    : undefined;
            const bgData = background?.is_background
                ? background.toJSON()
                : undefined;
            const bgOldShapes = bgData
                ? cloneForHistory(bgData.shapes || [])
                : undefined;
            const bgOldAnchors = bgData
                ? cloneForHistory(bgData.anchors || [])
                : undefined;

            withSuppressedMetricsKeyRecompute(() => {
                try {
                    withSuppressedModelRecording(() => {
                        this._translateContentsX(offset);

                        const bbox = this.getBoundingBox(false);
                        this.width = bbox
                            ? roundMetricValue(
                                  roundMetricValue(bbox.maxX) + currentRsb
                              )
                            : roundMetricValue(value + currentRsb);
                    });

                    this.translateMaterializedBackgroundDrawingContentsX(
                        offset
                    );

                    recordDrawingShapesGeometryChange(
                        this.getPath(),
                        oldShapes,
                        cloneForHistory(drawingData.shapes || []),
                        this
                    );
                    if (
                        oldAnchors.length ||
                        (drawingData.anchors || []).length
                    ) {
                        recordAndMarkDirty(
                            this,
                            'anchors',
                            oldAnchors,
                            cloneForHistory(drawingData.anchors || [])
                        );
                    }
                    recordAndMarkDirty(
                        this,
                        'width',
                        oldWidth,
                        drawingData.width
                    );
                } catch (error) {
                    if (hadShapes) {
                        drawingData.shapes = oldShapes;
                    } else {
                        delete drawingData.shapes;
                    }
                    if (hadAnchors) {
                        drawingData.anchors = oldAnchors;
                    } else {
                        delete drawingData.anchors;
                    }
                    drawingData.width = oldWidth;
                    if (bgData && bgOldShapes && bgOldAnchors) {
                        bgData.shapes = bgOldShapes;
                        bgData.anchors = bgOldAnchors;
                    }
                    throw error;
                }
            });
            return;
        }

        const bbox = this.getBoundingBox(false);
        const nextWidth = !bbox
            ? roundMetricValue(value)
            : roundMetricValue(roundMetricValue(bbox.maxX) + value);
        this._setDataProp('width', nextWidth);
    }

    private _translateContentsX(deltaX: number): void {
        translateDrawingContentsX(
            {
                shapes: this.shapes || [],
                anchors: this.anchors || [],
                getPathNodes: (shape) =>
                    shape.isPath() ? shape.asPath().nodes : null,
                getOrCreateComponentTransform: (shape) => {
                    if (!shape.isComponent()) {
                        return null;
                    }

                    const component = shape.asComponent();
                    if (!component.transform) {
                        component.transform =
                            DecomposedAffineTransform.identity();
                    } else if (Array.isArray(component.transform)) {
                        component.transform =
                            DecomposedAffineTransform.fromAffine(
                                component.transform
                            );
                    }
                    return component.transform;
                },
                shiftAnchor: (anchor, offset) => {
                    anchor.x += offset;
                }
            },
            deltaX
        );
    }

    /**
     * Keep an existing background drawing aligned with a foreground X shift.
     * Virtual empty backgrounds remain unmaterialized and are intentionally ignored.
     */
    translateMaterializedBackgroundDrawingContentsX(deltaX: number): void {
        if (this.is_background || deltaX === 0 || !this.background_drawing_id) {
            return;
        }

        const background = (this.parent() as Glyph | null)?.findDrawingById(
            this.background_drawing_id
        );
        if (
            !background?.is_background ||
            ((!background.shapes || background.shapes.length === 0) &&
                (!background.anchors || background.anchors.length === 0))
        ) {
            return;
        }

        const backgroundData = background.toJSON();
        const oldShapes = cloneForHistory(backgroundData.shapes || []);
        const oldAnchors = cloneForHistory(backgroundData.anchors || []);

        withSuppressedModelRecording(() => {
            background._translateContentsX(deltaX);
        });

        try {
            recordDrawingShapesGeometryChange(
                background.getPath(),
                oldShapes,
                cloneForHistory(backgroundData.shapes || []),
                background
            );
            if (oldAnchors.length || (backgroundData.anchors || []).length) {
                recordAndMarkDirty(
                    background,
                    'anchors',
                    oldAnchors,
                    cloneForHistory(backgroundData.anchors || [])
                );
            }
        } catch (error) {
            backgroundData.shapes = oldShapes;
            backgroundData.anchors = oldAnchors;
            throw error;
        }
    }

    /**
     * Resolve and apply this drawing's own metrics keys (left/right)
     * without scanning the full font. Use during interactive editing
     * (keyboard/mouse) where only the current drawing needs updating.
     */
    recomputeOwnMetricsKeys(): boolean {
        const glyph = this.parent() as Glyph | undefined;
        if (!glyph) return false;

        let changed = false;
        for (const side of ['left', 'right'] as SidebearingSide[]) {
            const key =
                side === 'left'
                    ? this.leftMetricsKey || glyph.leftMetricsKey
                    : this.rightMetricsKey || glyph.rightMetricsKey;
            if (!key) continue;

            const resolution = this.resolveMetricsKey(side);
            const applied = getAppliedMetricsKeySidebearing(
                this,
                side,
                resolution
            );
            const currentValue = side === 'left' ? this.lsb : this.rsb;
            if (
                applied.error ||
                applied.value === null ||
                Math.abs(currentValue - applied.value) <= METRIC_UPDATE_EPSILON
            ) {
                continue;
            }

            if (this.isAutomaticAlignedDrawing()) {
                changed = true;
                continue;
            }

            this.setDirectSidebearing(side, applied.value);
            changed = true;
        }
        return changed;
    }

    /**
     * True for a drawing of a variation: one that replaces its glyph inside
     * an axis range, listed under the glyph's variations.
     * @example
     * if drawing.isVariationDrawing(): print("variation")
     */
    isVariationDrawing(): boolean {
        return isFeatureVariationLayer(this.data);
    }

    isAutomaticAlignedDrawing(): boolean {
        const shapes = this.shapes || [];
        if (shapes.length === 0) {
            return false;
        }

        const components = shapes.filter((shape) => shape.isComponent());
        if (components.length === 0 || components.length !== shapes.length) {
            return false;
        }

        return components.every((shape) =>
            hasExplicitAutomaticComponentAlignment(shape.asComponent())
        );
    }

    /**
     * In-memory preflight for migrating manual composites. The composition
     * engine must be able to place every component, and the result must match
     * stored translations and width. Eligible layouts today: unattached
     * non-mark bases (including ligatures, using LTR kerning between them),
     * two or more components where every non-base attaches by anchors, or a
     * single component whose referenced glyph is not a mark (Unicode general
     * category does not start with M). Does not mutate the drawing.
     */
    matchesAutomaticCompositionPreflight(
        sourceDataCache?: WeakMap<object, AutomaticCompositionSourceData>
    ): boolean {
        if (this.isAutomaticAlignedDrawing()) {
            return true;
        }

        const layout = this.getAutomaticCompositionEligibilityLayout(
            sourceDataCache,
            { allowUnattachedStandaloneComponents: true }
        );
        if (!layout) {
            return false;
        }

        const components = this.components;
        for (let index = 0; index < components.length; index++) {
            const placement = layout.placements[index];
            if (!placement) {
                return false;
            }

            const transform = getAutomaticComponentTransform(components[index]);
            const currentX = transform.translation?.[0] ?? 0;
            const currentY = transform.translation?.[1] ?? 0;
            if (
                Math.abs(currentX - placement.translationX) >
                    METRIC_UPDATE_EPSILON ||
                Math.abs(currentY - placement.translationY) >
                    METRIC_UPDATE_EPSILON
            ) {
                return false;
            }
        }

        const nextWidth = this.getAutomaticCompositionDerivedWidth(layout);
        return (
            Math.abs(roundMetricValue(this.width) - nextWidth) <=
            METRIC_UPDATE_EPSILON
        );
    }

    /**
     * Whether the composition engine can place this component-only drawing.
     * Convert preflight and adding a component also allow unattached non-mark
     * bases (ligatures). Later unattached bases must still be non-marks.
     */
    private getAutomaticCompositionEligibilityLayout(
        sourceDataCache?: WeakMap<object, AutomaticCompositionSourceData>,
        options?: { allowUnattachedStandaloneComponents?: boolean }
    ): AutomaticCompositionLayout | null {
        if (this.is_background) {
            return null;
        }

        const shapes = this.shapes || [];
        const components = this.components;
        if (components.length === 0 || components.length !== shapes.length) {
            return null;
        }
        if (
            components.length === 1 &&
            !this.referencedGlyphIsAutomaticStandaloneCategory(components[0])
        ) {
            return null;
        }

        for (const component of components) {
            if (!this.getAutomaticComponentDrawing(component)) {
                return null;
            }
        }

        const layout = this.getAutomaticCompositionLayout(sourceDataCache, {
            allowManualComponents: true
        });
        if (!layout || layout.placements.length !== components.length) {
            return null;
        }

        const allowUnattachedStandalone =
            options?.allowUnattachedStandaloneComponents === true;
        for (let index = 0; index < components.length; index++) {
            const placement = layout.placements[index];
            if (!placement) {
                return null;
            }
            if (placement.hasAttachment) {
                continue;
            }
            if (index === 0 && !allowUnattachedStandalone) {
                continue;
            }
            if (index > 0 && !allowUnattachedStandalone) {
                return null;
            }
            if (
                index > 0 &&
                !this.referencedGlyphIsAutomaticStandaloneCategory(
                    components[index]
                )
            ) {
                return null;
            }
        }

        return layout;
    }

    private enableAutomaticCompositionIfEligible(): void {
        if (
            !this.getAutomaticCompositionEligibilityLayout(undefined, {
                allowUnattachedStandaloneComponents: true
            })
        ) {
            return;
        }

        for (const component of this.components) {
            if (!component.automaticAlignment) {
                component.automaticAlignment = true;
            }
        }

        this.rebuildAutomaticComposition();
        const glyphName = this.getGlyphName();
        if (glyphName) {
            this.getFont()?.recomputeMetricsKeys(new Set([glyphName]));
        }
    }

    /**
     * Whether this component's referenced glyph may stand alone as an
     * automatic one-component composite under the current category rules.
     */
    private referencedGlyphIsAutomaticStandaloneCategory(
        component: Component
    ): boolean {
        const referenced = this.getFont()?.findGlyph(component.reference);
        return isAutomaticStandaloneComponentCategory(
            referenced?.glyphData?.general_category
        );
    }

    /**
     * Copy kerning groups from resolved automatic bases onto this glyph.
     * Invoked only when enabling automatic alignment makes the drawing automatic.
     */
    assignAutomaticCompositeKerningGroups(): boolean {
        if (!this.isAutomaticAlignedDrawing()) {
            return false;
        }

        const font = this.getFont();
        const glyphName = this.getGlyphName();
        if (!font || !glyphName) {
            return false;
        }

        let changed = false;
        for (const side of ['left', 'right'] as const) {
            const terminal = this.resolveAutomaticKerningGroupTerminal(
                side,
                new Set()
            );
            if (!terminal?.name) {
                continue;
            }

            if (
                assignAutomaticCompositeKerningGroupsForSide(
                    font,
                    glyphSideToKerningGroupPairSide(side),
                    terminal.name,
                    glyphName
                )
            ) {
                changed = true;
            }
        }

        return changed;
    }

    private collectAutomaticBaseGlyphNames(): string[] {
        if (!this.isAutomaticAlignedDrawing()) {
            return [];
        }

        const layout = this.getAutomaticCompositionLayout();
        if (!layout) {
            return [];
        }

        const baseGlyphNames: string[] = [];
        const components = this.components;
        for (let index = 0; index < components.length; index++) {
            const component = components[index];
            const placement = layout.placements[index];
            if (
                !placement ||
                placement.attached ||
                !component.reference ||
                !this.getAutomaticComponentDrawing(component)
            ) {
                continue;
            }
            baseGlyphNames.push(component.reference);
        }

        return baseGlyphNames;
    }

    private resolveAutomaticKerningGroupTerminal(
        side: 'left' | 'right',
        visited: Set<string>
    ): Glyph | null {
        const glyph = this.parent() as Glyph | undefined;
        if (!glyph?.name) {
            return null;
        }
        if (visited.has(glyph.name)) {
            return glyph;
        }
        visited.add(glyph.name);

        if (!this.isAutomaticAlignedDrawing()) {
            return glyph;
        }

        const bases = this.collectAutomaticBaseGlyphNames();
        if (bases.length === 0) {
            return glyph;
        }

        const baseName = side === 'left' ? bases[0] : bases[bases.length - 1];
        const font = this.getFont();
        const baseGlyph = font?.findGlyph(baseName);
        if (!baseGlyph) {
            return glyph;
        }

        const baseDrawing =
            this.getMatchingDrawingOnGlyph(baseName) ?? baseGlyph.drawings?.[0];
        if (!baseDrawing?.isAutomaticAlignedDrawing()) {
            return baseGlyph;
        }

        return (
            baseDrawing.resolveAutomaticKerningGroupTerminal(side, visited) ??
            baseGlyph
        );
    }

    private getAutomaticComponentDrawing(
        component: Component
    ): Drawing | undefined {
        return (
            this.getMatchingDrawingOnGlyph(component.reference) ??
            this.getFont()?.findGlyph(component.reference)?.drawings?.[0]
        );
    }

    private collectOwnNamedAnchors(): ComputedAnchorMap {
        const anchors: ComputedAnchorMap = {};
        for (const anchor of this.anchors || []) {
            if (!anchor.name) {
                continue;
            }
            anchors[anchor.name] = {
                x: roundMetricValue(anchor.x),
                y: roundMetricValue(anchor.y)
            };
        }
        return anchors;
    }

    private hasStoredIncomingAttachmentAnchors(): boolean {
        return (this.anchors || []).some((anchor) =>
            isAutomaticAttachmentAnchor(anchor.name)
        );
    }

    private collectComputedAnchors(visited: Set<string>): ComputedAnchorMap {
        const glyphName = this.getGlyphName();
        if (glyphName && visited.has(glyphName)) {
            return {};
        }

        // A drawing that already stores attachment anchors (`_top`, `_bottom`,
        // …) is a complete composition source. Nested components are drawings
        // (dotbelow-ar → dotabove-ar) and must not contribute `_top` / `top`.
        if (this.hasStoredIncomingAttachmentAnchors()) {
            return {};
        }

        const nextVisited = new Set(visited);
        if (glyphName) {
            nextVisited.add(glyphName);
        }

        const computed: ComputedAnchorMap = {};
        for (const component of this.components) {
            const referencedDrawing =
                this.getAutomaticComponentDrawing(component);
            if (!referencedDrawing) {
                continue;
            }

            const { affine } = parseAutomaticCompositionAffine(
                getAutomaticComponentTransform(component)
            );
            const nested: ComputedAnchorMap = {
                ...referencedDrawing.collectComputedAnchors(nextVisited),
                ...referencedDrawing.collectOwnNamedAnchors()
            };
            for (const [name, point] of Object.entries(nested)) {
                const position = transformPointWithAffine(
                    affine,
                    point.x,
                    point.y
                );
                computed[name] = {
                    x: roundMetricValue(position.x),
                    y: roundMetricValue(position.y)
                };
            }
        }
        return computed;
    }

    private getAutomaticComponentAnchorChoices(
        incomingAnchorName: string,
        availableAnchors: Map<string, AutomaticCompositionAnchorPoint>,
        overrideAnchorName?: string
    ): string[] {
        const family = getAutomaticAnchorFamily(incomingAnchorName);
        if (!family) {
            return [];
        }

        const matchingAnchorNames = [...availableAnchors.keys()].filter(
            (anchorName) => getAutomaticAnchorFamily(anchorName) === family
        );
        if (matchingAnchorNames.length <= 1) {
            return matchingAnchorNames;
        }

        const exactFamilyName = family;
        const ordered = matchingAnchorNames.sort((left, right) => {
            if (left === overrideAnchorName) {
                return -1;
            }
            if (right === overrideAnchorName) {
                return 1;
            }
            if (left === exactFamilyName) {
                return -1;
            }
            if (right === exactFamilyName) {
                return 1;
            }
            return left.localeCompare(right);
        });

        return ordered;
    }

    private resolveAutomaticComponentAttachment(
        sourceData: AutomaticCompositionSourceData,
        availableAnchors: Map<string, AutomaticCompositionAnchorPoint>,
        overrideAnchorName?: string
    ): AutomaticCompositionAttachment | null {
        const chainedBaseEntryAnchor = sourceData.chainedBaseEntryAnchor;
        if (chainedBaseEntryAnchor) {
            const chainedBaseTargetAnchor = availableAnchors.get(
                CHAINED_BASE_EXIT_ANCHOR
            );
            if (chainedBaseTargetAnchor) {
                return {
                    sourceAnchor: chainedBaseEntryAnchor,
                    targetAnchorName: CHAINED_BASE_EXIT_ANCHOR,
                    targetAnchor: chainedBaseTargetAnchor,
                    kind: 'chained-base'
                };
            }
        }

        for (const incomingAnchor of sourceData.incomingAnchors) {
            if (!incomingAnchor.name) {
                continue;
            }

            const choices = this.getAutomaticComponentAnchorChoices(
                incomingAnchor.name,
                availableAnchors,
                overrideAnchorName
            );
            if (choices.length === 0) {
                continue;
            }

            const preferredTargetName =
                overrideAnchorName && choices.includes(overrideAnchorName)
                    ? overrideAnchorName
                    : choices[0];
            const targetAnchor = availableAnchors.get(preferredTargetName);
            if (!targetAnchor) {
                continue;
            }

            return {
                sourceAnchor: incomingAnchor,
                targetAnchorName: preferredTargetName,
                targetAnchor,
                kind: 'mark'
            };
        }

        return null;
    }

    private getAutomaticCompositionSourceData(
        componentDrawing: Drawing,
        sourceDataCache?: WeakMap<object, AutomaticCompositionSourceData>
    ): AutomaticCompositionSourceData {
        const cacheKey =
            componentDrawing.getAutomaticCompositionSourceCacheKey();
        const cachedSourceData = sourceDataCache?.get(cacheKey);
        if (cachedSourceData) {
            return cachedSourceData;
        }

        const outgoingAnchors: AutomaticCompositionSourceAnchor[] = [];
        const incomingAnchors: AutomaticCompositionSourceAnchor[] = [];
        let chainedBaseEntryAnchor: AutomaticCompositionSourceAnchor | null =
            null;

        const mergedAnchors = new Map<
            string,
            AutomaticCompositionSourceAnchor
        >();
        for (const [name, point] of Object.entries(
            componentDrawing.computedAnchors()
        )) {
            mergedAnchors.set(name, {
                name,
                x: point.x,
                y: point.y
            });
        }
        for (const anchor of componentDrawing.anchors || []) {
            if (!anchor.name) {
                continue;
            }
            mergedAnchors.set(anchor.name, {
                name: anchor.name,
                x: anchor.x,
                y: anchor.y
            });
        }

        for (const anchorData of mergedAnchors.values()) {
            if (isChainedBaseEntryAnchor(anchorData.name)) {
                chainedBaseEntryAnchor = anchorData;
            }

            if (isAutomaticAttachmentAnchor(anchorData.name)) {
                incomingAnchors.push(anchorData);
                continue;
            }

            outgoingAnchors.push(anchorData);
        }

        const sourceData: AutomaticCompositionSourceData = {
            shapes: componentDrawing.toJSON().shapes,
            width: componentDrawing.width,
            incomingAnchors,
            outgoingAnchors,
            chainedBaseEntryAnchor
        };

        sourceDataCache?.set(cacheKey, sourceData);
        return sourceData;
    }

    private collectAutomaticComponentAnchors(
        sourceData: AutomaticCompositionSourceData,
        componentTransform: number[]
    ): AutomaticCompositionAnchorPoint[] {
        const anchorPoints: AutomaticCompositionAnchorPoint[] = [];
        for (const anchor of sourceData.outgoingAnchors) {
            if (!anchor.name || isAutomaticAttachmentAnchor(anchor.name)) {
                continue;
            }

            const position = transformPointWithAffine(
                componentTransform,
                anchor.x,
                anchor.y
            );
            anchorPoints.push({
                name: anchor.name,
                x: position.x,
                y: position.y
            });
        }

        return anchorPoints;
    }

    private setComponentTranslation(
        component: Component,
        translationX: number,
        translationY: number
    ): boolean {
        const transform = getAutomaticComponentTransform(component);
        const currentX = transform.translation?.[0] ?? 0;
        const currentY = transform.translation?.[1] ?? 0;
        if (
            Math.abs(currentX - translationX) <= METRIC_UPDATE_EPSILON &&
            Math.abs(currentY - translationY) <= METRIC_UPDATE_EPSILON
        ) {
            return false;
        }

        component.transform = {
            ...transform,
            translation: [
                roundMetricValue(translationX),
                roundMetricValue(translationY)
            ]
        };
        return true;
    }

    private computeAutomaticCompositionLayoutFromInputs(
        inputs: AutomaticCompositionComponentInput[],
        sourceDataCache?: WeakMap<object, AutomaticCompositionSourceData>
    ): AutomaticCompositionLayout | null {
        if (inputs.length === 0) {
            return null;
        }

        const availableAnchors = new Map<
            string,
            AutomaticCompositionAnchorPoint
        >();
        const placements: AutomaticCompositionPlacement[] = [];
        let baseBounds: AutomaticCompositionLayout['baseBounds'] = null;
        let baseAdvanceWidth = 0;
        let baseAdvanceCursor = 0;
        let baseAdvanceMinX: number | null = null;
        let baseAdvanceMaxX: number | null = null;
        const leftAdjustment = this.getAutomaticSidebearingAdjustment('left');
        const font = this.getFont();
        const kerningStation = this.getKerningStationForComposition();
        let previousUnattachedBaseReference: string | null = null;

        for (const input of inputs) {
            const componentDrawing = input.reference
                ? (this.getMatchingDrawingOnGlyph(input.reference) ??
                  this.getFont()?.findGlyph(input.reference)?.drawings?.[0])
                : undefined;
            if (!componentDrawing) {
                const syncEngine =
                    typeof window !== 'undefined'
                        ? (window as Unsafe).patchSyncEngine
                        : (globalThis as Unsafe).patchSyncEngine;
                if (
                    input.reference &&
                    syncEngine?.isSparseGlyphUnloaded?.(input.reference) ===
                        true
                ) {
                    return null;
                }
                placements.push({
                    translationX: 0,
                    translationY: 0,
                    attached: false,
                    hasAttachment: false
                });
                continue;
            }

            const sourceData = this.getAutomaticCompositionSourceData(
                componentDrawing,
                sourceDataCache
            );

            const originalTransform = [...input.originalTransform];
            const baseTransform = [...originalTransform];
            baseTransform[4] = 0;
            baseTransform[5] = 0;

            const attachment = this.resolveAutomaticComponentAttachment(
                sourceData,
                availableAnchors,
                input.overrideAnchorName
            );

            let stickyFirstBaseX = originalTransform[4];
            if (
                baseAdvanceCursor === 0 &&
                Math.abs(leftAdjustment) > METRIC_UPDATE_EPSILON &&
                Math.abs(stickyFirstBaseX - leftAdjustment) <=
                    METRIC_UPDATE_EPSILON
            ) {
                stickyFirstBaseX = 0;
            }
            const isUnattachedBase = !attachment;
            const kerningDelta =
                isUnattachedBase &&
                previousUnattachedBaseReference &&
                input.reference &&
                font &&
                kerningStation
                    ? resolveKerningValueForGlyphPair(
                          kerningStation.kerning,
                          previousUnattachedBaseReference,
                          input.reference,
                          font.first_kern_groups,
                          font.second_kern_groups
                      )
                    : 0;
            let translationX =
                baseAdvanceCursor === 0
                    ? stickyFirstBaseX
                    : roundMetricValue(baseAdvanceCursor + kerningDelta);
            let translationY = originalTransform[5];
            let attached = false;
            const contributesBaseMetrics =
                !attachment || attachment.kind === 'chained-base';

            if (attachment) {
                const sourcePosition = transformPointWithAffine(
                    baseTransform,
                    attachment.sourceAnchor.x,
                    attachment.sourceAnchor.y
                );
                translationX = attachment.targetAnchor.x - sourcePosition.x;
                translationY = attachment.targetAnchor.y - sourcePosition.y;
                attached = attachment.kind === 'mark';
            }

            placements.push({
                translationX: roundMetricValue(translationX),
                translationY: roundMetricValue(translationY),
                attached,
                hasAttachment: Boolean(attachment)
            });

            if (isUnattachedBase && input.reference) {
                previousUnattachedBaseReference = input.reference;
            }

            const appliedTransform = [...baseTransform];
            appliedTransform[4] = translationX;
            appliedTransform[5] = translationY;

            if (contributesBaseMetrics) {
                const componentShapes = sourceData.shapes;
                if (componentShapes) {
                    const componentBounds = Drawing.calculateShapeBounds(
                        componentShapes,
                        appliedTransform
                    );
                    if (componentBounds) {
                        baseBounds = baseBounds
                            ? {
                                  minX: Math.min(
                                      baseBounds.minX,
                                      componentBounds.minX
                                  ),
                                  minY: Math.min(
                                      baseBounds.minY,
                                      componentBounds.minY
                                  ),
                                  maxX: Math.max(
                                      baseBounds.maxX,
                                      componentBounds.maxX
                                  ),
                                  maxY: Math.max(
                                      baseBounds.maxY,
                                      componentBounds.maxY
                                  ),
                                  width: 0,
                                  height: 0
                              }
                            : { ...componentBounds };
                    }
                }

                const advanceStart = transformPointWithAffine(
                    appliedTransform,
                    0,
                    0
                );
                const advanceEnd = transformPointWithAffine(
                    appliedTransform,
                    sourceData.width,
                    0
                );
                const advanceMin = Math.min(advanceStart.x, advanceEnd.x);
                const advanceMax = Math.max(advanceStart.x, advanceEnd.x);

                baseAdvanceMinX =
                    baseAdvanceMinX === null
                        ? advanceMin
                        : Math.min(baseAdvanceMinX, advanceMin);
                baseAdvanceMaxX =
                    baseAdvanceMaxX === null
                        ? advanceMax
                        : Math.max(baseAdvanceMaxX, advanceMax);
                baseAdvanceCursor = roundMetricValue(
                    Math.max(baseAdvanceCursor, advanceMax)
                );
                baseAdvanceWidth = roundMetricValue(
                    (baseAdvanceMaxX ?? 0) - (baseAdvanceMinX ?? 0)
                );
            }

            for (const anchorPoint of this.collectAutomaticComponentAnchors(
                sourceData,
                appliedTransform
            )) {
                availableAnchors.set(anchorPoint.name, anchorPoint);
            }
        }

        if (baseBounds) {
            baseBounds.width = baseBounds.maxX - baseBounds.minX;
            baseBounds.height = baseBounds.maxY - baseBounds.minY;
        }

        return {
            placements,
            baseBounds,
            baseAdvanceWidth: roundMetricValue(baseAdvanceWidth)
        };
    }

    private getAutomaticCompositionInputsFromComponents(): AutomaticCompositionComponentInput[] {
        return this.components.map((component) => {
            const { affine } = parseAutomaticCompositionAffine(
                getAutomaticComponentTransform(component)
            );
            return {
                reference: component.reference ?? null,
                originalTransform: affine,
                overrideAnchorName: component.anchor
            };
        });
    }

    private getAutomaticCompositionLayout(
        sourceDataCache?: WeakMap<object, AutomaticCompositionSourceData>,
        options?: { allowManualComponents?: boolean }
    ): AutomaticCompositionLayout | null {
        const allowManualComponents = options?.allowManualComponents === true;
        const cacheKey =
            this.data && typeof this.data === 'object'
                ? (this.data as object)
                : null;
        if (!allowManualComponents && cacheKey) {
            if (drawingLayoutCache.has(cacheKey)) {
                return drawingLayoutCache.get(cacheKey) ?? null;
            }

            if (!this.isAutomaticAlignedDrawing()) {
                drawingLayoutCache.set(cacheKey, null);
                return null;
            }
        }

        const components = this.components;
        const shapes = this.shapes || [];
        if (
            components.length === 0 ||
            (allowManualComponents && components.length !== shapes.length)
        ) {
            if (!allowManualComponents && cacheKey) {
                drawingLayoutCache.set(cacheKey, null);
            }
            return null;
        }

        const layout = this.computeAutomaticCompositionLayoutFromInputs(
            this.getAutomaticCompositionInputsFromComponents(),
            sourceDataCache
        );
        if (!allowManualComponents && cacheKey) {
            drawingLayoutCache.set(cacheKey, layout);
        }
        return layout;
    }

    private getAutomaticSidebearingAdjustment(side: SidebearingSide): number {
        const glyph = this.parent() as Glyph | undefined;
        const drawingFormatSpecific = this.data.format_specific as
            Record<string, Unsafe> | undefined;
        const glyphFormatSpecific = glyph?.format_specific as
            Record<string, Unsafe> | undefined;
        const key = normalizeMetricsKeyValue(
            (drawingFormatSpecific?.[
                getDrawingMetricFormatSpecificKey(side)
            ] as string | undefined) ??
                (glyphFormatSpecific?.[
                    getGlyphMetricFormatSpecificKey(side)
                ] as string | undefined)
        );
        const font = this.getFont();
        if (!key || !font || !isAutomaticSidebearingOverrideKey(key)) {
            return 0;
        }

        const parsed = parseMetricsKey(font, key);
        if ('error' in parsed || parsed.kind !== 'automatic-offset') {
            return 0;
        }

        return parsed.delta;
    }

    private getAutomaticCompositionDerivedWidth(
        layout: AutomaticCompositionLayout
    ): number {
        return roundMetricValue(
            layout.baseAdvanceWidth +
                this.getAutomaticSidebearingAdjustment('left') +
                this.getAutomaticSidebearingAdjustment('right')
        );
    }

    getAutomaticComponentTargetAnchorOptions(component: Component): string[] {
        if (!this.isAutomaticAlignedDrawing()) {
            return [];
        }

        const components = this.components;
        const targetIndex = components.findIndex((item) =>
            areSameModelObject(item, component)
        );
        if (targetIndex < 0) {
            return [];
        }

        const layout = this.getAutomaticCompositionLayout();
        if (!layout) {
            return [];
        }

        const availableAnchors = new Map<
            string,
            AutomaticCompositionAnchorPoint
        >();

        for (let index = 0; index < targetIndex; index++) {
            const currentComponent = components[index];
            const componentDrawing =
                this.getAutomaticComponentDrawing(currentComponent);
            const placement = layout.placements[index];
            if (!componentDrawing || !placement) {
                continue;
            }

            const { affine } = parseAutomaticCompositionAffine(
                getAutomaticComponentTransform(currentComponent)
            );
            affine[4] = placement.translationX;
            affine[5] = placement.translationY;

            const sourceData =
                this.getAutomaticCompositionSourceData(componentDrawing);

            for (const anchorPoint of this.collectAutomaticComponentAnchors(
                sourceData,
                affine
            )) {
                availableAnchors.set(anchorPoint.name, anchorPoint);
            }
        }

        const componentDrawing = this.getAutomaticComponentDrawing(component);
        if (!componentDrawing) {
            return [];
        }

        const sourceData =
            this.getAutomaticCompositionSourceData(componentDrawing);
        for (const incomingAnchor of sourceData.incomingAnchors) {
            if (!incomingAnchor.name) {
                continue;
            }

            const choices = this.getAutomaticComponentAnchorChoices(
                incomingAnchor.name,
                availableAnchors,
                component.anchor
            );
            if (choices.length > 0) {
                return choices;
            }
        }

        return [];
    }

    rebuildAutomaticComposition(
        sourceDataCache?: WeakMap<object, AutomaticCompositionSourceData>
    ): boolean {
        const layout = this.getAutomaticCompositionLayout(sourceDataCache);
        if (!layout) {
            return false;
        }

        let changed = false;
        const components = this.components;
        for (let index = 0; index < components.length; index++) {
            const placement = layout.placements[index];
            if (!placement) {
                continue;
            }

            if (
                this.setComponentTranslation(
                    components[index],
                    placement.translationX,
                    placement.translationY
                )
            ) {
                changed = true;
            }
        }

        const nextWidth = this.getAutomaticCompositionDerivedWidth(layout);
        if (Math.abs(this.width - nextWidth) > METRIC_UPDATE_EPSILON) {
            this.width = nextWidth;
            changed = true;
        }

        return changed;
    }

    /**
     * Apply automatic component anchoring and derived width to mutable drawing
     * data without mutating the model drawing itself.
     *
     * This is used by live editor interactions, such as resize-box scaling,
     * where component transforms are already edited on a working copy and only
     * the automatic translations and width need to be refreshed.
     */
    applyAutomaticCompositionToDrawingData(
        drawingData: {
            shapes?: Unsafe[];
            width?: number;
        },
        sourceDataCache?: WeakMap<object, AutomaticCompositionSourceData>
    ): boolean {
        if (
            !this.isAutomaticAlignedDrawing() ||
            !Array.isArray(drawingData.shapes)
        ) {
            return false;
        }

        const parsed = this.parseDrawingDataCompositionInputs(
            drawingData.shapes
        );
        if (!parsed) {
            return false;
        }

        const layout = this.computeAutomaticCompositionLayoutFromInputs(
            parsed.inputs,
            sourceDataCache
        );
        if (!layout || layout.placements.length !== parsed.entries.length) {
            return false;
        }

        let changed = false;
        for (let index = 0; index < parsed.entries.length; index++) {
            const entry = parsed.entries[index];
            const placement = layout.placements[index];
            if (!placement) {
                continue;
            }

            const dxChanged =
                Math.abs(entry.originalAffine[4] - placement.translationX) >
                METRIC_UPDATE_EPSILON;
            const dyChanged =
                Math.abs(entry.originalAffine[5] - placement.translationY) >
                METRIC_UPDATE_EPSILON;
            if (!dxChanged && !dyChanged) {
                continue;
            }
            changed = true;

            if (
                !entry.usesArrayTransform &&
                entry.componentData.transform &&
                typeof entry.componentData.transform === 'object' &&
                !Array.isArray(entry.componentData.transform)
            ) {
                entry.componentData.transform.translation = [
                    placement.translationX,
                    placement.translationY
                ];
            } else {
                const appliedTransform = [...entry.originalAffine];
                appliedTransform[4] = placement.translationX;
                appliedTransform[5] = placement.translationY;
                entry.componentData.transform = entry.usesArrayTransform
                    ? appliedTransform
                    : DecomposedAffineTransform.fromAffine(appliedTransform);
            }
        }

        const nextWidth = this.getAutomaticCompositionDerivedWidth(layout);
        if (
            drawingData.width === undefined ||
            Math.abs(drawingData.width - nextWidth) > METRIC_UPDATE_EPSILON
        ) {
            drawingData.width = nextWidth;
            changed = true;
        }

        return changed;
    }

    private parseDrawingDataCompositionInputs(shapes: Unsafe[]): {
        inputs: AutomaticCompositionComponentInput[];
        entries: {
            componentData: Unsafe;
            originalAffine: number[];
            usesArrayTransform: boolean;
        }[];
    } | null {
        const entries: {
            componentData: Unsafe;
            originalAffine: number[];
            usesArrayTransform: boolean;
        }[] = [];
        const inputs: AutomaticCompositionComponentInput[] = [];

        for (const shape of shapes) {
            if (
                !shape ||
                typeof shape !== 'object' ||
                !('reference' in shape || 'Component' in shape)
            ) {
                return null;
            }

            const componentData = (
                'Component' in shape ? shape.Component : shape
            ) as Unsafe;
            const { affine, usesArrayTransform } =
                parseAutomaticCompositionAffine(componentData.transform);
            const overrideAnchorName =
                typeof componentData.format_specific?.[
                    GLYPHS_COMPONENT_ANCHOR_KEY
                ] === 'string'
                    ? (componentData.format_specific[
                          GLYPHS_COMPONENT_ANCHOR_KEY
                      ] as string)
                    : undefined;

            entries.push({
                componentData,
                originalAffine: affine,
                usesArrayTransform
            });
            inputs.push({
                reference:
                    typeof componentData.reference === 'string'
                        ? componentData.reference
                        : null,
                originalTransform: affine,
                overrideAnchorName
            });
        }

        if (entries.length === 0) {
            return null;
        }

        return { inputs, entries };
    }

    private getPrimaryAutoAlignedComponentDrawing(): Drawing | undefined {
        const firstComponentShape = (this.shapes || []).find((shape) =>
            shape.isComponent()
        );
        if (!firstComponentShape) {
            return undefined;
        }

        const reference = firstComponentShape.asComponent().reference;
        if (!reference) {
            return undefined;
        }

        return this.getMetricsReferenceDrawingOnGlyph(reference);
    }

    private getAutomaticDerivedSidebearing(
        side: SidebearingSide
    ): number | null {
        const layout = this.getAutomaticCompositionLayout();
        if (!layout) {
            return null;
        }

        const baseBounds = layout.baseBounds;
        const automaticWidth = layout.baseAdvanceWidth;
        if (!baseBounds) {
            return side === 'left' ? 0 : automaticWidth;
        }

        return side === 'left'
            ? roundMetricValue(baseBounds.minX)
            : roundMetricValue(automaticWidth - baseBounds.maxX);
    }

    private getEffectiveDesignspaceLocation(): DesignspaceLocation | undefined {
        if (this.location && Object.keys(this.location).length > 0) {
            return this.location;
        }

        const font = this.getFont();
        const stationId = this.getStationId();
        if (!font || !stationId) {
            return undefined;
        }

        return font.findStation(stationId)?.location;
    }

    private getMetricsReferenceDrawingOnGlyph(
        glyphName: string
    ): Drawing | undefined {
        return this.getMatchingDrawingOnGlyph(glyphName);
    }

    resolveMetricsKey(
        side: SidebearingSide,
        stack: Set<string> = new Set()
    ): MetricsKeyResolution {
        const input = this.getEffectiveSidebearingKey(side);
        const makeResult = (
            value: number | null,
            error: string | null,
            referencedGlyphNames: string[] = [],
            isLocal = this.hasLocalSidebearingKey(side),
            resultInput = input ?? ''
        ): MetricsKeyResolution => ({
            input: resultInput,
            value,
            error,
            referencedGlyphNames,
            isLocal
        });

        if (!input) {
            return makeResult(
                this.getDirectSidebearing(side),
                null,
                [],
                false,
                ''
            );
        }

        const font = this.getFont();
        if (!font) {
            return makeResult(null, 'Drawing is not attached to a font');
        }

        const cycleKey = `${(this.parent() as Glyph)?.name || ''}:${this.id || ''}:${side}`;
        if (stack.has(cycleKey)) {
            return makeResult(null, 'Metrics key cycle detected');
        }

        stack.add(cycleKey);

        try {
            const parsed = parseMetricsKey(font, input);
            if ('error' in parsed) {
                return makeResult(null, parsed.error);
            }

            const automaticDerivedSidebearing =
                this.isAutomaticAlignedDrawing() &&
                !isAutomaticSidebearingOverrideKey(input)
                    ? this.getAutomaticDerivedSidebearing(side)
                    : null;
            const makeResolvedOrAuto = (
                resolvedValue: number
            ): MetricsKeyResolution =>
                automaticDerivedSidebearing === resolvedValue
                    ? makeResult(
                          automaticDerivedSidebearing,
                          null,
                          parsed.referencedGlyphNames,
                          false,
                          ''
                      )
                    : makeResult(
                          resolvedValue,
                          null,
                          parsed.referencedGlyphNames
                      );

            if (parsed.kind === 'constant') {
                return makeResolvedOrAuto(roundMetricValue(parsed.value));
            }

            if (parsed.kind === 'automatic-offset') {
                if (!this.isAutomaticAlignedDrawing()) {
                    return makeResult(roundMetricValue(parsed.delta), null);
                }

                const baseSidebearing =
                    this.getAutomaticDerivedSidebearing(side) ??
                    (() => {
                        const baseDrawing =
                            this.getPrimaryAutoAlignedComponentDrawing();
                        if (!baseDrawing) {
                            return this.getDirectSidebearing(side);
                        }

                        const componentResolution =
                            baseDrawing.resolveMetricsKey(side, stack);
                        return componentResolution.error ||
                            componentResolution.value === null
                            ? baseDrawing.getDirectSidebearing(side)
                            : componentResolution.value;
                    })();

                return makeResult(
                    roundMetricValue(baseSidebearing + parsed.delta),
                    null
                );
            }

            let targetDrawing: Drawing | undefined;
            if (parsed.glyphName) {
                targetDrawing = this.getMetricsReferenceDrawingOnGlyph(
                    parsed.glyphName
                );
                if (!targetDrawing) {
                    const targetGlyph = font.findGlyph(parsed.glyphName);
                    targetDrawing = targetGlyph?.drawings?.[0];
                }

                if (!targetDrawing) {
                    return makeResult(
                        null,
                        `Could not resolve glyph ${parsed.glyphName}`,
                        parsed.referencedGlyphNames
                    );
                }
            } else {
                targetDrawing = this;
            }

            const targetSide = parsed.mirror
                ? side === 'left'
                    ? 'right'
                    : 'left'
                : side;

            let baseValue: number | null = null;
            if (parsed.offsetY !== null) {
                const measured = targetDrawing.getSidebearingsAtHeight(
                    parsed.offsetY
                );
                if (!measured) {
                    return makeResult(
                        null,
                        `Could not measure sidebearings at height ${parsed.offsetY}`,
                        parsed.referencedGlyphNames
                    );
                }
                baseValue =
                    targetSide === 'left' ? measured.left : measured.right;
            } else {
                const targetKey =
                    targetDrawing.getLocalSidebearingKey(targetSide) ??
                    targetDrawing.getGlobalSidebearingKey(targetSide);

                if (targetKey) {
                    const nested = targetDrawing.resolveMetricsKey(
                        targetSide,
                        stack
                    );
                    if (nested.error || nested.value === null) {
                        return makeResult(
                            null,
                            nested.error,
                            parsed.referencedGlyphNames
                        );
                    }
                    baseValue = nested.value;
                } else {
                    baseValue = targetDrawing.getDirectSidebearing(targetSide);
                }
            }

            const resolvedValue = applyMetricOperation(
                baseValue,
                parsed.operation
            );
            if (resolvedValue === null || !Number.isFinite(resolvedValue)) {
                return makeResult(
                    null,
                    'Invalid metrics-key calculation',
                    parsed.referencedGlyphNames
                );
            }

            return makeResolvedOrAuto(roundMetricValue(resolvedValue));
        } finally {
            stack.delete(cycleKey);
        }
    }

    applySidebearingInput(
        side: SidebearingSide,
        rawValue: string
    ): MetricsKeyResolution {
        const input = rawValue.trim();
        const label = getSidebearingTransactionLabel(side);
        const glyphName = (this.parent() as Glyph)?.name;
        const isPlainNumericInput = isPlainNumericText(input);
        const forceLocal = input.startsWith('==');
        const useLocalKeyStorage = forceLocal;
        const updateScope: 'layer' | 'font' =
            !isPlainNumericInput && !useLocalKeyStorage ? 'font' : 'layer';
        const glyphNameList = [glyphName].filter(Boolean) as string[];

        const recomputeDependentMetrics = (
            affectedGlyphNames: Set<string>
        ): void => {
            const dependentGlyphNames =
                this.getFont()?.recomputeMetricsKeys(affectedGlyphNames) ||
                new Set<string>();
            for (const dependentGlyphName of dependentGlyphNames) {
                affectedGlyphNames.add(dependentGlyphName);
            }
        };

        return withBridgeTransaction(
            label,
            'keyboard-sidebearing',
            null,
            () => {
                if (!input) {
                    this.clearEffectiveSidebearingKey(side);
                    const affectedGlyphNames = new Set<string>(
                        [glyphName].filter(Boolean) as string[]
                    );
                    recomputeDependentMetrics(affectedGlyphNames);
                    return {
                        ...this.resolveMetricsKey(side),
                        updateScope,
                        affectedGlyphNames: [...affectedGlyphNames]
                    };
                }

                if (
                    this.isAutomaticAlignedDrawing() &&
                    !/^==?[+-]/.test(input)
                ) {
                    return {
                        input,
                        value: null,
                        error: 'Automatic sidebearings only accept =+/- or ==+/- adjustments',
                        referencedGlyphNames: [],
                        isLocal: this.hasLocalSidebearingKey(side),
                        updateScope: 'layer',
                        affectedGlyphNames: glyphNameList
                    };
                }

                if (isPlainNumericInput) {
                    this.clearEffectiveSidebearingKey(side);
                    this.setDirectSidebearing(side, Number(input));
                    const affectedGlyphNames = new Set<string>(
                        [glyphName].filter(Boolean) as string[]
                    );
                    recomputeDependentMetrics(affectedGlyphNames);
                    return {
                        input,
                        value: Number(input),
                        error: null,
                        referencedGlyphNames: [],
                        isLocal: false,
                        updateScope,
                        affectedGlyphNames: [...affectedGlyphNames]
                    };
                }

                const font = this.getFont();
                const rejection = font
                    ? metricsKeyInputRejection(font, input)
                    : null;
                if (rejection) {
                    return {
                        input,
                        value: null,
                        error: rejection,
                        referencedGlyphNames: [],
                        isLocal: this.hasLocalSidebearingKey(side),
                        updateScope: 'layer',
                        affectedGlyphNames: glyphNameList,
                        rejected: true
                    };
                }

                if (useLocalKeyStorage) {
                    if (side === 'left') {
                        this.leftMetricsKey = input;
                    } else {
                        this.rightMetricsKey = input;
                    }
                } else {
                    this.setEffectiveSidebearingKey(side, input, false);
                }
                const resolution = this.resolveMetricsKey(side);
                if (resolution.error || resolution.value === null) {
                    return {
                        ...resolution,
                        updateScope,
                        affectedGlyphNames: glyphNameList
                    };
                }

                const applied = getAppliedMetricsKeySidebearing(
                    this,
                    side,
                    resolution
                );
                if (applied.error || applied.value === null) {
                    return {
                        ...resolution,
                        value: null,
                        error: applied.error,
                        updateScope,
                        affectedGlyphNames: glyphNameList
                    };
                }

                const affectedGlyphNames = new Set<string>(
                    [glyphName].filter(Boolean) as string[]
                );

                if (!this.isAutomaticAlignedDrawing()) {
                    this.setDirectSidebearing(side, applied.value);
                }

                recomputeDependentMetrics(affectedGlyphNames);
                return {
                    ...resolution,
                    updateScope,
                    affectedGlyphNames: [...affectedGlyphNames]
                };
            },
            this
        );
    }

    private getGlobalSidebearingKey(side: SidebearingSide): string | undefined {
        const glyph = this.parent() as Glyph;
        if (!glyph) {
            return undefined;
        }

        return side === 'left' ? glyph.leftMetricsKey : glyph.rightMetricsKey;
    }

    get leftMetricsKey(): string | undefined {
        return localMetricsKeyStorageToPublic(
            this.getLocalSidebearingKey('left')
        );
    }

    set leftMetricsKey(value: string | undefined) {
        assertModelMutationAllowed();
        this.setLocalSidebearingKey(
            'left',
            localMetricsKeyPublicToStorage(value, this.getFont())
        );
    }

    get rightMetricsKey(): string | undefined {
        return localMetricsKeyStorageToPublic(
            this.getLocalSidebearingKey('right')
        );
    }

    set rightMetricsKey(value: string | undefined) {
        assertModelMutationAllowed();
        this.setLocalSidebearingKey(
            'right',
            localMetricsKeyPublicToStorage(value, this.getFont())
        );
    }

    getPathSegment(): (string | number)[] {
        const drawingId = this.data.id;
        return drawingId ? ['layers', drawingId] : ['layers', this._index];
    }

    private getStationId(): string | undefined {
        return this.station?.master;
    }

    /**
     * Get the resolved station object for this drawing.
     * Returns a Station only when this drawing is a DefaultForMaster drawing.
     */
    getStation(): Station | undefined {
        const drawingStation = this.station;
        if (!drawingStation || drawingStation.type !== 'DefaultForMaster') {
            return undefined;
        }

        const glyph = this.parent() as Glyph;
        if (!glyph) return undefined;

        const font = glyph.parent() as Font;
        if (!font) return undefined;

        return font.findStation(drawingStation.master);
    }

    private getKerningStationForComposition(): Station | undefined {
        const drawingStation = this.station;
        if (
            !drawingStation ||
            (drawingStation.type !== 'DefaultForMaster' &&
                drawingStation.type !== 'AssociatedWithMaster')
        ) {
            return undefined;
        }

        return this.getFont()?.findStation(drawingStation.master);
    }

    private collectUnattachedAutomaticBaseReferencePairs(): Array<
        [string, string]
    > {
        if (!this.isAutomaticAlignedDrawing()) {
            return [];
        }

        const layout = this.getAutomaticCompositionLayout();
        if (!layout) {
            return [];
        }

        const pairs: Array<[string, string]> = [];
        let previousReference: string | null = null;
        const components = this.components;
        for (let index = 0; index < components.length; index++) {
            const placement = layout.placements[index];
            const reference = components[index]?.reference;
            if (!placement || placement.hasAttachment || !reference) {
                continue;
            }
            if (previousReference) {
                pairs.push([previousReference, reference]);
            }
            previousReference = reference;
        }
        return pairs;
    }

    /**
     * True when this automatic drawing stacks unattached bases that resolve to
     * the kerning pair (`glyph` or `@group` keys).
     */
    usesAutomaticLigatureKerningPair(
        firstKey: string,
        secondKey: string
    ): boolean {
        const font = this.getFont();
        if (!font) {
            return false;
        }

        for (const [
            leftRef,
            rightRef
        ] of this.collectUnattachedAutomaticBaseReferencePairs()) {
            const leftKeys = getKerningOperandKeys(
                leftRef,
                font.first_kern_groups
            );
            const rightKeys = getKerningOperandKeys(
                rightRef,
                font.second_kern_groups
            );
            if (leftKeys.includes(firstKey) && rightKeys.includes(secondKey)) {
                return true;
            }
        }
        return false;
    }

    /**
     * True when an unattached ligature operand is one of the glyphs whose
     * kern-group membership just changed (`first` = left of the pair).
     */
    usesAutomaticLigatureKerningGroupMembership(
        pairSide: 'first' | 'second',
        glyphNames: Iterable<string>
    ): boolean {
        let names: ReadonlySet<string>;
        if (glyphNames instanceof Set) {
            names = glyphNames;
        } else {
            const normalized = new Set<string>();
            for (const name of glyphNames) {
                if (typeof name === 'string' && name.length > 0) {
                    normalized.add(name);
                }
            }
            names = normalized;
        }
        if (names.size === 0) {
            return false;
        }

        for (const [
            leftRef,
            rightRef
        ] of this.collectUnattachedAutomaticBaseReferencePairs()) {
            if (
                pairSide === 'first' &&
                leftRef.length > 0 &&
                names.has(leftRef)
            ) {
                return true;
            }
            if (
                pairSide === 'second' &&
                rightRef.length > 0 &&
                names.has(rightRef)
            ) {
                return true;
            }
        }
        return false;
    }

    getComputedName(): string {
        if (isAssociatedFreeDrawing(this)) {
            return 'Free drawing';
        }

        const station = this.getStation();
        if (!station) {
            return this.name && this.name.trim() !== '' ? this.name : 'Default';
        }

        const stationName = station.toJSON().name;
        if (typeof stationName === 'string') {
            return stationName;
        }
        if (stationName?.dflt) {
            return stationName.dflt;
        }
        if (stationName?.en) {
            return stationName.en;
        }

        const firstName = Object.values(stationName || {}).find(
            (value) => typeof value === 'string'
        );
        return typeof firstName === 'string' ? firstName : 'Default';
    }

    get width(): number {
        const addr = this._getRustDocAddress();
        if (addr) {
            const w = getRustDocBackend().doc_drawing_get_width(
                addr.handle,
                addr.glyphIdx,
                addr.layerIdx
            );
            if (!Number.isNaN(w)) return w;
        }
        return this.data.width;
    }

    set width(value: number) {
        assertModelMutationAllowed();
        assertFiniteDrawingMetric('width', value);
        const rounded = roundMetricValue(value);
        if (canUseDirectRustCascade(this)) {
            const addr = this._getRustDocAddress();
            if (addr) {
                const mutated = runRustSetWidthAndCascade(
                    addr.handle,
                    addr.glyphIdx,
                    addr.layerIdx,
                    rounded,
                    0
                );
                if (mutated) {
                    this.invalidateLayoutCache();
                    const font = this.getFont();
                    for (const name of mutated) {
                        const g = font?.findGlyph(name);
                        if (g) {
                            for (const d of g.drawings || []) {
                                d.invalidateLayoutCache();
                            }
                        }
                    }
                    return;
                }
            }
        }
        this._setDataProp('width', rounded);
    }

    /**
     * Get the left sidebearing (LSB) - the distance from x=0 to the left edge of the bounding box
     * @returns The left sidebearing value, or 0 if no geometry
     */
    get lsb(): number {
        return this.getDirectSidebearing('left');
    }

    private _setSidebearingProperty(
        side: SidebearingSide,
        value: number
    ): void {
        assertModelMutationAllowed();
        assertFiniteDrawingMetric(side, value);
        const ownerFont = this.getFont();
        const ownerGlyphName = (this.parent() as Glyph)?.name;
        if (
            canUseDirectRustCascade(this) &&
            (!ownerFont ||
                !ownerGlyphName ||
                !ownerFont._hasAdvancedMetricsKeyOrBraceFallback([
                    ownerGlyphName
                ]))
        ) {
            const addr = this._getRustDocAddress();
            if (addr) {
                const mutated =
                    side === 'left'
                        ? runRustSetLsbAndCascade(
                              addr.handle,
                              addr.glyphIdx,
                              addr.layerIdx,
                              value,
                              0
                          )
                        : runRustSetRsbAndCascade(
                              addr.handle,
                              addr.glyphIdx,
                              addr.layerIdx,
                              value,
                              0
                          );
                if (mutated) {
                    this.invalidateLayoutCache();
                    const font = this.getFont();
                    for (const name of mutated) {
                        const g = font?.findGlyph(name);
                        if (g) {
                            for (const d of g.drawings || []) {
                                d.invalidateLayoutCache();
                            }
                        }
                    }
                    return;
                }
            }
        }
        withBridgeTransaction(
            getSidebearingTransactionLabel(side),
            'keyboard-sidebearing',
            null,
            () => {
                this.setDirectSidebearing(side, value);
                this.getFont()?.recomputeMetricsKeys(
                    new Set([(this.parent() as Glyph)?.name].filter(Boolean)),
                    { stationId: this.getStation?.()?.id ?? undefined }
                );
            },
            this
        );
    }

    /**
     * Set the left sidebearing (LSB) by translating all geometry horizontally
     * This updates the position of all paths, components, and anchors, and adjusts width accordingly
     * @param value - The new left sidebearing value
     */
    set lsb(value: number) {
        this._setSidebearingProperty('left', value);
    }

    /**
     * Get the right sidebearing (RSB) - the distance from the right edge of the bounding box to the advance width
     * @returns The right sidebearing value, or the width if no geometry
     */
    get rsb(): number {
        return this.getDirectSidebearing('right');
    }

    /**
     * Set the right sidebearing (RSB) by adjusting the advance width
     * This only changes the width, not the geometry position
     * @param value - The new right sidebearing value
     */
    set rsb(value: number) {
        this._setSidebearingProperty('right', value);
    }

    /**
     * Whether this drawing is linked for editor multi-drawing operations.
     * This is editor-only runtime state keyed by glyph and drawing ID; it is not persisted into font data.
     */
    get linked(): boolean {
        if (!this.id) {
            return true;
        }

        const outlineEditor = getOutlineEditorDrawingLinkController();
        if (!outlineEditor) {
            return true;
        }

        return outlineEditor.isDrawingLinked!(this.id, this.getGlyphName());
    }

    set linked(value: boolean) {
        assertModelMutationAllowed();
        if (!this.id) {
            return;
        }

        const outlineEditor = getOutlineEditorDrawingLinkController();
        if (!outlineEditor) {
            return;
        }

        const linked = Boolean(value);
        outlineEditor.setDrawingLinked!(this.id, linked, this.getGlyphName());
        refreshDrawingLinkageUi(this.getGlyphName(), this.id, linked);
    }

    get name(): string | undefined {
        return this.data.name;
    }

    set name(value: string | undefined) {
        this._setDataProp('name', value);
    }

    get id(): string | undefined {
        return this.data.id;
    }

    set id(value: string | undefined) {
        this._setDataProp('id', value);
    }

    /**
     * Tagged drawing-to-station link: `{ "type": "DefaultForMaster", "master": id }`,
     * `"AssociatedWithMaster"`, or `"FreeFloating"` (`master` optional).
     * @example
     * drawing.station["type"]  # `type` is a Python keyword
     * drawing.station.master
     */
    get station(): Babelfont.LayerType | undefined {
        const drawingId = this.data.id || '[no-drawing-id]';
        assertTaggedDrawingStation(
            this.data.master,
            `Drawing#${drawingId}.station`
        );
        return getLiveMutableValue(this, 'master', this.data.master, () => {
            const currentDrawingId = this.data.id || '[no-drawing-id]';
            assertTaggedDrawingStation(
                this.data.master,
                `Drawing#${currentDrawingId}.station`
            );
            return this.data.master;
        });
    }

    set station(value: Babelfont.LayerType | undefined) {
        assertModelMutationAllowed();
        const drawingId = this.data.id || '[no-drawing-id]';
        assertTaggedDrawingStation(value, `Drawing#${drawingId}.station(set)`);
        this._setDataProp('master', value);
    }

    /**
     * Smart-component location: glyph-axis tag → userspace value.
     */
    get smart_component_location(): UserspaceLocation | undefined {
        return this._getLiveProp('smart_component_location');
    }

    set smart_component_location(value: UserspaceLocation | undefined) {
        this._setDataProp('smart_component_location', value);
    }

    get guides(): Guide[] | undefined {
        return getGuidesForOwner(
            this,
            this.data.guides,
            this._guideWrappers,
            (wrappers) => {
                this._guideWrappers = wrappers;
            },
            'Drawing.guides is a read-only collection view. Use addGuide() or removeGuide() for structural edits.'
        );
    }

    /**
     * Current UI selection on this drawing.
     * Assign a node, anchor, component, guide, or a list of them to replace the selection.
     */
    get selection(): SelectableDrawingObject[] {
        const outlineEditor = getOutlineEditorSelectionController();
        const selection = outlineEditor
            ? this.getSelectionSnapshotFromOutlineEditor(outlineEditor)
            : [];

        return getReadOnlyCollectionValue(
            selection,
            'Drawing.selection is a derived UI selection view. Assign a new selection list to change it.'
        );
    }

    set selection(
        value:
            | SelectableDrawingObject
            | SelectableDrawingObject[]
            | null
            | undefined
    ) {
        assertModelMutationAllowed();
        this._setSelectionFromPython(value);
    }

    get shapes(): Shape[] | undefined {
        const shapes = this.data?.shapes;
        if (!shapes) return undefined;
        if (
            !this._shapeWrappers ||
            this._shapeWrappers.length !== shapes.length ||
            (this._shapeWrappers.length > 0 &&
                !this._shapeWrappers[0].isBoundToArray(shapes))
        ) {
            this._shapeWrappers = shapes.map(
                (_: Unsafe, i: number) => new Shape(shapes, i, this)
            );
        }
        return getReadOnlyCollectionValue(
            this._shapeWrappers!,
            'Drawing.shapes is a read-only collection view. Use addPath(), addComponent(), addShape(), or removeShape() for structural edits.'
        );
    }

    /**
     * Direct path objects in this drawing, ready to use without Shape.asPath()
     * @example
     * path = drawing.paths[0]
     */
    get paths(): Path[] {
        const addr = this._getRustDocAddress();
        if (addr) {
            const backend = getRustDocBackend();
            const rev = backend.doc_revision(addr.handle);
            if (
                this._pathWrappersReadOnly &&
                this._pathWrappersDocRev === rev
            ) {
                return this._pathWrappersReadOnly;
            }
            const indices = backend.doc_drawing_path_indices(
                addr.handle,
                addr.glyphIdx,
                addr.layerIdx
            );
            const shapesProxy =
                indices.length > 0
                    ? createRustDocArrayProxyAtPath<PathData[]>(addr.handle, [
                          'glyphs',
                          addr.glyphIdx,
                          'layers',
                          addr.layerIdx,
                          'shapes'
                      ])
                    : null;
            const filtered: Path[] = new Array(indices.length);
            for (let i = 0; i < indices.length; i++) {
                const shapeIdx = indices[i];
                const shape = new Shape(shapesProxy!, shapeIdx, this);
                filtered[i] = new Path(shapesProxy!, shapeIdx, shape);
            }
            this._pathWrappersReadOnly = getReadOnlyCollectionValue(
                filtered,
                'Drawing.paths is a read-only collection view. Use addPath() or removeShape() for structural edits.'
            );
            this._pathWrappersDocRev = rev;
            return this._pathWrappersReadOnly;
        }
        const shapes = this.shapes || [];
        const filtered: Path[] = [];
        for (let i = 0; i < shapes.length; i++) {
            const shape = shapes[i];
            if (shape.isPath()) {
                filtered.push(shape.asPath());
            }
        }
        return getReadOnlyCollectionValue(
            filtered,
            'Drawing.paths is a read-only collection view. Use addPath() or removeShape() for structural edits.'
        );
    }

    /**
     * Direct component objects in this drawing, ready to use without Shape.asComponent()
     * @example
     * component = drawing.components[0]
     */
    get components(): Component[] {
        const shapes = this.shapes || [];
        const filtered: Component[] = [];
        for (let i = 0; i < shapes.length; i++) {
            const shape = shapes[i];
            if (shape.isComponent()) {
                filtered.push(shape.asComponent());
            }
        }
        return getReadOnlyCollectionValue(
            filtered,
            'Drawing.components is a read-only collection view. Use addComponent() or removeShape() for structural edits.'
        );
    }

    get anchors(): Anchor[] | undefined {
        if (!this.data.anchors) return undefined;
        if (
            !this._anchorWrappers ||
            this._anchorWrappers.length !== this.data.anchors.length ||
            (this._anchorWrappers.length > 0 &&
                !this._anchorWrappers[0].isBoundToArray(this.data.anchors))
        ) {
            this._anchorWrappers = this.data.anchors.map(
                (_: Unsafe, i: number) => new Anchor(this.data.anchors, i, this)
            );
        }
        return getReadOnlyCollectionValue(
            this._anchorWrappers!,
            'Drawing.anchors is a read-only collection view. Use addAnchor() or removeAnchor() for structural edits.'
        );
    }

    findAnchor(anchorName: string): Anchor | undefined {
        return this.anchors?.find((anchor) => anchor.name === anchorName);
    }

    /**
     * Anchors inherited from this drawing's component stack, in this drawing's
     * coordinate space. Stored anchors on this drawing are not included; later
     * components overwrite earlier names. Nested components are walked
     * recursively unless this drawing already stores an incoming attachment
     * anchor (`_top`, `_bottom`, …): those nested shapes are drawings, not
     * identity, so their anchors are omitted.
     * @example
     * anchors = drawing.computedAnchors()
     * top = anchors["top"]
     */
    computedAnchors(): ComputedAnchorMap {
        const stamp = this.computedAnchorsStamp();
        const cached = (
            this as Drawing & {
                _computedAnchorsCache?: {
                    stamp: string;
                    value: ComputedAnchorMap;
                };
            }
        )._computedAnchorsCache;
        if (cached && cached.stamp === stamp) {
            return cached.value;
        }
        const value = this.collectComputedAnchors(new Set());
        (
            this as Drawing & {
                _computedAnchorsCache?: {
                    stamp: string;
                    value: ComputedAnchorMap;
                };
            }
        )._computedAnchorsCache = { stamp, value };
        return value;
    }

    private computedAnchorsStamp(): string {
        const parts: string[] = [];
        const formatTransform = (
            t:
                | {
                      translation?: number[];
                      scale?: number[];
                      rotation?: number;
                      skew?: number[];
                      tcenter?: number[];
                  }
                | null
                | undefined
        ): string => {
            if (!t) {
                return 'null';
            }
            const tr = t.translation;
            const sc = t.scale;
            const sk = t.skew;
            const tc = t.tcenter;
            return `${tr ? `${tr[0]},${tr[1]}` : ''};${sc ? `${sc[0]},${sc[1]}` : ''};${t.rotation ?? ''};${sk ? `${sk[0]},${sk[1]}` : ''};${tc ? `${tc[0]},${tc[1]}` : ''}`;
        };
        const visit = (drawing: Drawing, seen: Set<string>) => {
            const glyphName = drawing.getGlyphName() || '';
            if (glyphName && seen.has(glyphName)) {
                return;
            }
            if (glyphName) {
                seen.add(glyphName);
            }
            const anchors = (drawing.anchors || [])
                .map((anchor) => `${anchor.name}:${anchor.x},${anchor.y}`)
                .join(';');
            const referencedDrawings: Drawing[] = [];
            const components = (drawing.components || [])
                .map((component) => {
                    const referenced =
                        drawing.getAutomaticComponentDrawing(component);
                    if (referenced) {
                        referencedDrawings.push(referenced);
                    }
                    return `${component.reference}@${formatTransform(component.transform)}`;
                })
                .join('|');
            parts.push(
                `${glyphName}#${drawing.id || ''}[${anchors}](${components})`
            );
            for (const referenced of referencedDrawings) {
                visit(referenced, seen);
            }
        };
        visit(this, new Set());
        return parts.join('||');
    }

    /**
     * RGBA color channels `r`, `g`, `b`, `a`.
     */
    get color(): Babelfont.Color | undefined {
        return this.data.color;
    }

    set color(value: Babelfont.Color | undefined) {
        this._setDataProp('color', value);
    }

    get drawing_index(): number | undefined {
        return this.data.layer_index;
    }

    set drawing_index(value: number | undefined) {
        this._setDataProp('layer_index', value);
    }

    get is_background(): boolean | undefined {
        return this.data.is_background;
    }

    set is_background(value: boolean | undefined) {
        this._setDataProp('is_background', value);
    }

    get background_drawing_id(): string | undefined {
        return this.data.background_layer_id;
    }

    set background_drawing_id(value: string | undefined) {
        this._setDataProp('background_layer_id', value);
    }

    /**
     * The paired background drawing. Empty backgrounds are transient until a path
     * or component is added, so merely accessing this property does not alter
     * the glyph.
     */
    get backgroundDrawing(): Drawing {
        if (this.is_background) {
            if (this._virtualBackgroundOwner) {
                return this._virtualBackgroundOwner;
            }
            const foreground = this.parent()?.drawings?.find(
                (drawing: Drawing) => drawing.background_drawing_id === this.id
            );
            return foreground || this;
        }

        const glyph = this.parent() as Glyph | null;
        const existing = this.background_drawing_id
            ? glyph?.findDrawingById(this.background_drawing_id)
            : undefined;
        if (existing?.is_background) {
            return existing;
        }

        const virtualBackground = new Drawing(
            [
                {
                    id: `background-${this.id || this._index}`,
                    width: this.width,
                    master: this.station,
                    location: this.location,
                    is_background: true,
                    background_layer_id: this.id
                }
            ],
            0,
            glyph
        );
        virtualBackground._virtualBackgroundOwner = this;
        return virtualBackground;
    }

    private ensureMaterializedBackgroundDrawing(): void {
        if (!this._virtualBackgroundOwner) {
            return;
        }

        const owner = this._virtualBackgroundOwner;
        const glyph = owner.parent() as Glyph | null;
        if (!glyph) {
            throw new Error(
                'Cannot materialize a background drawing without a glyph'
            );
        }

        const background = glyph.addBackgroundDrawing(owner);
        this._parent = background._parent;
        this._index = background._index;
        this._parentObject = glyph;
        this._virtualBackgroundOwner = null;
    }

    /**
     * The free drawing’s own designspace location. Access axis tags as attributes
     * (`drawing.location.wght`). Absent when the drawing sits at its station.
     */
    get location(): DesignspaceLocation | undefined {
        return this._getLiveProp('location');
    }

    set location(value: DesignspaceLocation | undefined) {
        this._setDataProp('location', value);
    }

    getPluginSetting(pluginId: string, settingId: string): unknown {
        return readPluginSettingValue(this, pluginId, settingId);
    }

    setPluginSetting(
        pluginId: string,
        settingId: string,
        value: unknown
    ): void {
        writePluginSettingInTransaction(this, pluginId, settingId, value);
    }

    /**
     * Add a new shape to the drawing
     */
    addShape(shape: Babelfont.Shape): Shape {
        assertModelMutationAllowed();
        return this.withFingerprintChangeEvent(() => {
            assertModelMutationAllowed();
            if (
                this.is_background &&
                !('nodes' in shape) &&
                !('reference' in shape)
            ) {
                throw new Error(
                    'Background drawings can only contain paths and components'
                );
            }
            this.ensureMaterializedBackgroundDrawing();
            const { id: _id, ...storedShape } = shape as unknown as Record<
                string,
                unknown
            >;
            return this._insertShapeRecordAt(
                this.data.shapes?.length ?? 0,
                shape,
                storedShape
            );
        });
    }

    /**
     * Add a new path to the drawing
     * @example
     * path = drawing.addPath(closed=True)
     */
    addPath(closed: boolean | Record<string, Unsafe> = true): Path {
        assertModelMutationAllowed();
        // Pyodide/JS interop can pass keyword arguments as an object,
        // e.g. addPath(closed=True) may arrive as { closed: true }.
        const resolvedClosed =
            typeof closed === 'boolean'
                ? closed
                : !!closed && typeof closed === 'object' && 'closed' in closed
                  ? !!(closed as Unsafe).closed
                  : true;

        const pathData: Babelfont.Path = {
            id: generateStableId(),
            nodes: [],
            closed: resolvedClosed
        };
        const shapeData: Babelfont.Shape = pathData;
        const shape = this.addShape(shapeData);
        return shape.asPath();
    }

    /**
     * Add a new component to the drawing. If the drawing is then eligible for
     * automatic composition (component-only, and the engine can place every
     * component — including unattached non-mark bases as a ligature), automatic
     * alignment is enabled on every component and the drawing is recomposed in
     * the same transaction.
     * @example
     * component = drawing.addComponent("A")
     * # With transformation matrix (legacy 6-element format converted to DecomposedAffine)
     * component = drawing.addComponent("acutecomb", [1, 0, 0, 1, 250, 500])
     */
    addComponent(
        reference: string,
        transform?: number[] | Babelfont.DecomposedAffine
    ): Component {
        assertModelMutationAllowed();
        return withBridgeTransaction(
            'Add component',
            'keyboard-outline',
            null,
            () => {
                const componentData: Babelfont.Component = {
                    id: generateStableId(),
                    reference,
                    transform: this.normalizeTransform(transform)
                };
                const shapeData: Babelfont.Shape = componentData;
                const shape = this.addShape(shapeData);
                this.enableAutomaticCompositionIfEligible();
                return shape.asComponent();
            },
            this
        );
    }

    /**
     * Normalize transform to DecomposedAffine format
     * Converts legacy 6-element affine matrix to DecomposedAffine
     */
    private normalizeTransform(
        transform?: number[] | Babelfont.DecomposedAffine
    ): Babelfont.DecomposedAffine {
        if (!transform) {
            return DecomposedAffineTransform.identity();
        }

        if (Array.isArray(transform)) {
            return DecomposedAffineTransform.fromAffine(transform);
        }

        return transform;
    }

    private resolveShapeIndex(
        shapeOrIndex: number | Shape | Path | Component
    ): number | null {
        if (typeof shapeOrIndex === 'number') {
            return shapeOrIndex;
        }

        const shapes = this.shapes || [];

        if (shapeOrIndex instanceof Shape) {
            const parentDrawing = shapeOrIndex.parent();
            if (parentDrawing !== this) {
                return null;
            }
            const index = shapes.indexOf(shapeOrIndex);
            if (index >= 0) return index;
            const rawIdx = (shapeOrIndex as Unsafe)._index;
            if (
                typeof rawIdx === 'number' &&
                rawIdx >= 0 &&
                rawIdx < shapes.length &&
                shapeOrIndex.isBoundToArray(this.data.shapes)
            ) {
                return rawIdx;
            }
            return null;
        }

        if (shapeOrIndex instanceof Path || shapeOrIndex instanceof Component) {
            const parentShape = shapeOrIndex.parent();
            if (
                !(parentShape instanceof Shape) ||
                parentShape.parent() !== this
            ) {
                return null;
            }
            const index = shapes.indexOf(parentShape);
            if (index >= 0) return index;
            const rawIdx = (parentShape as Unsafe)._index;
            if (
                typeof rawIdx === 'number' &&
                rawIdx >= 0 &&
                rawIdx < shapes.length &&
                parentShape.isBoundToArray(this.data.shapes)
            ) {
                return rawIdx;
            }
            return null;
        }

        return null;
    }

    private resolvePathShapeIndex(
        pathOrIndex: number | Shape | Path
    ): number | null {
        if (typeof pathOrIndex === 'number') {
            const shapes = this.shapes || [];
            let pathIndex = 0;

            for (let shapeIndex = 0; shapeIndex < shapes.length; shapeIndex++) {
                if (!shapes[shapeIndex].isPath()) {
                    continue;
                }

                if (pathIndex === pathOrIndex) {
                    return shapeIndex;
                }

                pathIndex += 1;
            }

            return null;
        }

        const shapeIndex = this.resolveShapeIndex(pathOrIndex);
        if (shapeIndex === null) {
            return null;
        }

        const shape = this.shapes?.[shapeIndex];
        return shape?.isPath() ? shapeIndex : null;
    }

    private _insertShapeRecordAt(
        index: number,
        shape: Babelfont.Shape,
        recordedValue: unknown
    ): Shape {
        const hadShapes = Array.isArray(this.data.shapes);
        if (!this.data.shapes) {
            this.data.shapes = [];
        }
        const boundedIndex = Math.max(
            0,
            Math.min(index, this.data.shapes.length)
        );
        assertModelMutationAllowed();
        this.data.shapes.splice(boundedIndex, 0, shape);
        this._shapeWrappers = null;
        try {
            recordAddAndMarkDirty(
                [...this.getPath(), 'shapes', boundedIndex],
                recordedValue,
                this
            );
        } catch (error) {
            this.data.shapes.splice(boundedIndex, 1);
            if (!hadShapes) {
                delete this.data.shapes;
            }
            this._shapeWrappers = null;
            throw error;
        }
        return new Shape(this.data.shapes, boundedIndex, this);
    }

    /**
     * Insert a new shape at the specified index
     */
    insertShapeAt(index: number, shape: Babelfont.Shape): Shape {
        assertModelMutationAllowed();
        return this.withFingerprintChangeEvent(() => {
            assertModelMutationAllowed();
            return this._insertShapeRecordAt(index, shape, shape);
        });
    }

    /**
     * Move selected shapes as a unit in z-order. Linked drawings with a matching
     * fingerprint receive the same index permutation.
     *
     * `backward` / `forward` swap each selected index with the adjacent
     * unselected neighbor so relative selection order is preserved.
     * `back` / `front` extract the selection in current order and insert it
     * at the start or end.
     *
     * @returns Map from previous shape index to new shape index.
     */
    moveShapes(
        indexes: number[],
        command: ShapeZOrderCommand
    ): Map<number, number> {
        assertModelMutationAllowed();
        const linkedDrawings = [...this._getLinkedDrawings()];
        let rebuiltAnyAutomatic = false;
        const mapping = this.applyShapeZOrderMove(indexes, command, () => {
            rebuiltAnyAutomatic = true;
        });
        for (const linkedDrawing of linkedDrawings) {
            linkedDrawing.applyShapeZOrderMove(indexes, command, () => {
                rebuiltAnyAutomatic = true;
            });
        }
        if (rebuiltAnyAutomatic) {
            const glyphName = this.getGlyphName();
            if (glyphName) {
                this.getFont()?.recomputeMetricsKeys(new Set([glyphName]));
            }
        }
        return mapping;
    }

    private applyShapeZOrderMove(
        indexes: number[],
        command: ShapeZOrderCommand,
        onAutomaticRebuilt?: () => void
    ): Map<number, number> {
        return this.withFingerprintChangeEvent(() => {
            assertModelMutationAllowed();
            const shapes = this.data.shapes;
            const identity = new Map<number, number>();
            if (!Array.isArray(shapes) || shapes.length === 0) {
                return identity;
            }

            const selected = [
                ...new Set(
                    indexes.filter(
                        (index) =>
                            Number.isInteger(index) &&
                            index >= 0 &&
                            index < shapes.length
                    )
                )
            ].sort((a, b) => a - b);
            if (selected.length === 0) {
                return identity;
            }

            const order = shapes.map((_, index) => index);
            const selectedSet = new Set(selected);
            if (command === 'backward') {
                for (let i = 1; i < order.length; i++) {
                    if (
                        selectedSet.has(order[i]) &&
                        !selectedSet.has(order[i - 1])
                    ) {
                        const swapped = order[i - 1];
                        order[i - 1] = order[i];
                        order[i] = swapped;
                    }
                }
            } else if (command === 'forward') {
                for (let i = order.length - 2; i >= 0; i--) {
                    if (
                        selectedSet.has(order[i]) &&
                        !selectedSet.has(order[i + 1])
                    ) {
                        const swapped = order[i + 1];
                        order[i + 1] = order[i];
                        order[i] = swapped;
                    }
                }
            } else if (command === 'back') {
                const extracted = order.filter((index) =>
                    selectedSet.has(index)
                );
                const remaining = order.filter(
                    (index) => !selectedSet.has(index)
                );
                order.length = 0;
                order.push(...extracted, ...remaining);
            } else {
                const extracted = order.filter((index) =>
                    selectedSet.has(index)
                );
                const remaining = order.filter(
                    (index) => !selectedSet.has(index)
                );
                order.length = 0;
                order.push(...remaining, ...extracted);
            }

            const mapping = new Map<number, number>();
            let changed = false;
            for (let newIndex = 0; newIndex < order.length; newIndex++) {
                const oldIndex = order[newIndex];
                mapping.set(oldIndex, newIndex);
                if (oldIndex !== newIndex) {
                    changed = true;
                }
            }
            if (!changed) {
                return mapping;
            }

            const oldShapes = cloneForHistory(shapes);
            this.data.shapes = order.map((oldIndex) => shapes[oldIndex]);
            this._shapeWrappers = null;
            this.invalidateLayoutCache();
            try {
                recordAndMarkDirty(this, 'shapes', oldShapes, this.data.shapes);
            } catch (error) {
                this.data.shapes = oldShapes;
                this._shapeWrappers = null;
                this.invalidateLayoutCache();
                throw error;
            }
            if (this.isAutomaticAlignedDrawing()) {
                this.rebuildAutomaticComposition();
                onAutomaticRebuilt?.();
            }
            return mapping;
        });
    }

    /**
     * Split an open path into two open paths at an interior on-curve node.
     */
    splitOpenPathAtNode(
        pathOrIndex: number | Shape | Path,
        nodeIndex: number
    ): { shapeIndex: number; insertedShapeIndex: number } | null {
        return this.withFingerprintChangeEvent(() => {
            assertModelMutationAllowed();
            const shapeIndex = this.resolvePathShapeIndex(pathOrIndex);
            if (shapeIndex === null) {
                return null;
            }

            const shape = this.shapes?.[shapeIndex];
            const path = shape?.isPath() ? shape.asPath() : null;
            if (!path || path.closed) {
                return null;
            }

            const rawSourcePath = this.data.shapes?.[shapeIndex] as
                Babelfont.Path | undefined;
            const previousSourceNodes = Array.isArray(rawSourcePath?.nodes)
                ? rawSourcePath.nodes.map((node) => cloneNodeData(node))
                : null;
            const splitPath = path._splitOpenPathAtNode(nodeIndex);
            if (!splitPath) {
                return null;
            }

            const insertedShapeIndex = shapeIndex + 1;
            const insertedShape: Babelfont.Shape = splitPath;
            const hadShapes = Array.isArray(this.data.shapes);
            if (!this.data.shapes) {
                this.data.shapes = [];
            }
            assertModelMutationAllowed();
            this.data.shapes.splice(insertedShapeIndex, 0, insertedShape);
            this._shapeWrappers = null;
            try {
                recordAddAndMarkDirty(
                    [...this.getPath(), 'shapes', insertedShapeIndex],
                    insertedShape,
                    this
                );
            } catch (error) {
                this.data.shapes.splice(insertedShapeIndex, 1);
                if (rawSourcePath && previousSourceNodes) {
                    rawSourcePath.nodes = previousSourceNodes;
                }
                if (!hadShapes) {
                    delete this.data.shapes;
                }
                this._shapeWrappers = null;
                throw error;
            }

            return { shapeIndex, insertedShapeIndex };
        });
    }

    /**
     * Connect two open-path endpoints or close a single open path by merging its endpoints.
     */
    connectOpenPathEndpoints(
        sourcePathOrIndex: number | Shape | Path,
        sourceEdge: 'start' | 'end',
        targetPathOrIndex: number | Shape | Path,
        targetEdge: 'start' | 'end'
    ): {
        shapeIndex: number;
        boundaryNodeIndex: number;
        closed: boolean;
    } | null {
        return this.withFingerprintChangeEvent(() => {
            const sourceShapeIndex =
                this.resolvePathShapeIndex(sourcePathOrIndex);
            const targetShapeIndex =
                this.resolvePathShapeIndex(targetPathOrIndex);
            if (sourceShapeIndex === null || targetShapeIndex === null) {
                return null;
            }

            const sourceShape = this.shapes?.[sourceShapeIndex];
            const targetShape = this.shapes?.[targetShapeIndex];
            const sourcePath = sourceShape?.isPath()
                ? sourceShape.asPath()
                : null;
            const targetPath = targetShape?.isPath()
                ? targetShape.asPath()
                : null;
            if (
                !sourcePath ||
                !targetPath ||
                sourcePath.closed ||
                targetPath.closed
            ) {
                return null;
            }

            const sourcePathData = sourcePath.toJSON();
            const targetPathData = targetPath.toJSON();
            const sourceNodes = Array.isArray(sourcePathData.nodes)
                ? sourcePathData.nodes.map((node) => cloneNodeData(node))
                : [];
            const targetNodes = Array.isArray(targetPathData.nodes)
                ? targetPathData.nodes.map((node) => cloneNodeData(node))
                : [];

            if (sourceShapeIndex === targetShapeIndex) {
                if (sourceEdge === targetEdge) {
                    return null;
                }

                const startNode = sourceNodes[0] || null;
                const endNode = sourceNodes[sourceNodes.length - 1] || null;
                const shouldMergeCoincidentEndpoints = Boolean(
                    startNode &&
                    endNode &&
                    startNode.x === endNode.x &&
                    startNode.y === endNode.y
                );
                const changed = shouldMergeCoincidentEndpoints
                    ? sourcePath._closeOpenPathByMerge()
                    : sourcePath._closeOpenPath();
                if (!changed) {
                    return null;
                }

                return {
                    shapeIndex: sourceShapeIndex,
                    boundaryNodeIndex: 0,
                    closed: true
                };
            }

            const connectedNodes = connectOpenPathNodeArrays(
                sourceNodes,
                sourceEdge,
                targetNodes,
                targetEdge
            );
            if (!connectedNodes) {
                return null;
            }

            const removeShapeIndexes = [
                sourceShapeIndex,
                targetShapeIndex
            ].sort((left, right) => right - left);
            const insertedShapeIndex = Math.min(
                sourceShapeIndex,
                targetShapeIndex
            );
            const connectedShape: Babelfont.Shape = {
                nodes: connectedNodes.nodes,
                closed: false
            };

            if (!this.data.shapes) {
                return null;
            }

            const previousShapes = JSON.parse(
                JSON.stringify(this.data.shapes)
            ) as Babelfont.Shape[];
            try {
                for (const shapeIndex of removeShapeIndexes) {
                    if (
                        shapeIndex < 0 ||
                        shapeIndex >= this.data.shapes.length
                    ) {
                        this.data.shapes = previousShapes;
                        this._shapeWrappers = null;
                        return null;
                    }
                    assertModelMutationAllowed();
                    const [removedShape] = this.data.shapes.splice(
                        shapeIndex,
                        1
                    );
                    if (removedShape === undefined) {
                        this.data.shapes = previousShapes;
                        this._shapeWrappers = null;
                        return null;
                    }
                    recordRemoveAndMarkDirty(
                        [...this.getPath(), 'shapes', shapeIndex],
                        removedShape,
                        this
                    );
                }

                assertModelMutationAllowed();

                this.data.shapes.splice(insertedShapeIndex, 0, connectedShape);
                this._shapeWrappers = null;
                recordAddAndMarkDirty(
                    [...this.getPath(), 'shapes', insertedShapeIndex],
                    connectedShape,
                    this
                );
            } catch (error) {
                this.data.shapes = previousShapes;
                this._shapeWrappers = null;
                throw error;
            }

            return {
                shapeIndex: insertedShapeIndex,
                boundaryNodeIndex: connectedNodes.boundaryNodeIndex,
                closed: false
            };
        });
    }

    /**
     * Remove a shape at the specified index
     */
    removeShape(
        shapeOrIndex: number | Shape | Path | Component,
        options?: { skipAutomaticRebuild?: boolean }
    ): void {
        assertModelMutationAllowed();
        this.withFingerprintChangeEvent(() => {
            if (!this.data.shapes) {
                return;
            }

            const index = this.resolveShapeIndex(shapeOrIndex);
            if (index === null) {
                return;
            }

            if (index < 0 || index >= this.data.shapes.length) {
                return;
            }

            assertModelMutationAllowed();

            const [removedShape] = this.data.shapes.splice(index, 1);
            if (removedShape === undefined) {
                return;
            }
            this._shapeWrappers = null; // Invalidate cache
            try {
                recordRemoveAndMarkDirty(
                    [...this.getPath(), 'shapes', index],
                    removedShape,
                    this
                );
            } catch (error) {
                this.data.shapes.splice(index, 0, removedShape);
                this._shapeWrappers = null;
                throw error;
            }
            if (
                removedShape &&
                typeof removedShape === 'object' &&
                ('reference' in removedShape || 'Component' in removedShape)
            ) {
                this.getFont()?.invalidateReverseComponentIndex();
            }
            if (!options?.skipAutomaticRebuild) {
                if (this.isAutomaticAlignedDrawing()) {
                    this.invalidateLayoutCache();
                    this.rebuildAutomaticComposition();
                    const glyphName = this.getGlyphName();
                    if (glyphName) {
                        this.getFont()?.recomputeMetricsKeys(
                            new Set([glyphName])
                        );
                    }
                } else {
                    recomputeMetricsKeysForModelDrawing(this);
                }
            }
        });
    }

    /**
     * Add a new anchor to the drawing
     * @example
     * anchor = drawing.addAnchor(250, 700, "top")
     */
    addAnchor(x: number, y: number, name?: string): Anchor {
        assertModelMutationAllowed();
        if (this.is_background) {
            throw new Error('Background drawings cannot contain anchors');
        }
        const hadAnchors = Array.isArray(this.data.anchors);
        if (!this.data.anchors) {
            this.data.anchors = [];
        }
        const anchorData: Babelfont.Anchor = { id: generateStableId(), x, y };
        if (name) {
            anchorData.name = name;
        }
        assertModelMutationAllowed();
        this.data.anchors.push(anchorData);
        this._anchorWrappers = null; // Invalidate cache
        const index = this.data.anchors.length - 1;
        try {
            recordAddAndMarkDirty(
                [...this.getPath(), 'anchors', index],
                anchorData,
                this
            );
        } catch (error) {
            this.data.anchors.splice(index, 1);
            if (!hadAnchors) {
                delete this.data.anchors;
            }
            this._anchorWrappers = null;
            throw error;
        }
        this.invalidateLayoutCache();
        if (canUseDirectRustCascade(this)) {
            recomputeMetricsKeysForModelDrawing(this);
        }
        return new Anchor(this.data.anchors, index, this);
    }

    addGuide(
        pos: Babelfont.Position,
        name?: string,
        color?: Babelfont.Color
    ): Guide {
        assertModelMutationAllowed();
        if (this.is_background) {
            throw new Error('Background drawings cannot contain guides');
        }
        return addGuideToOwner(
            this,
            this.data,
            () => {
                this._guideWrappers = null;
            },
            pos,
            name,
            color
        );
    }

    /**
     * Remove an anchor at the specified index
     */
    removeAnchor(index: number): void {
        assertModelMutationAllowed();
        if (this.data.anchors) {
            if (index < 0 || index >= this.data.anchors.length) {
                return;
            }

            const [removedAnchor] = this.data.anchors.splice(index, 1);
            if (removedAnchor === undefined) {
                return;
            }
            this._anchorWrappers = null; // Invalidate cache
            try {
                recordRemoveAndMarkDirty(
                    [...this.getPath(), 'anchors', index],
                    removedAnchor,
                    this
                );
            } catch (error) {
                this.data.anchors.splice(index, 0, removedAnchor);
                this._anchorWrappers = null;
                throw error;
            }
            this.invalidateLayoutCache();
            if (canUseDirectRustCascade(this)) {
                recomputeMetricsKeysForModelDrawing(this);
            }
        }
    }

    removeGuide(index: number): void {
        removeGuideFromOwner(
            this,
            this.data,
            () => {
                this._guideWrappers = null;
            },
            index
        );
    }

    /**
     * Process a path into Bezier curve segments
     * Handles the babelfont node format where:
     * - Nodes can have 'type' (lowercase: o, c, l, q, etc.) or 'nodetype' (capitalized: OffCurve, Curve, Line, etc.)
     * - Segments are sequences: [oncurve] [offcurve*] [oncurve]
     * - For closed paths, the path can start with offcurve nodes
     *
     * @param pathData - Path data with nodes array and closed flag
     * @returns Array of Bezier curve segments, each with {points, type}
     */
    public static processPathSegments(pathData: {
        nodes: Unsafe[];
        closed?: boolean;
    }): Array<{
        points: Array<{ x: number; y: number }>;
        type: 'line' | 'quadratic' | 'cubic';
    }> {
        return buildPathSegmentDescriptors(pathData).map((segment) => ({
            points: segment.points.map((point) => ({
                x: point.x,
                y: point.y
            })),
            type: segment.type
        }));
    }

    public static getPathSegmentDescriptors(pathData: {
        nodes: Unsafe[];
        closed?: boolean;
    }): Array<{
        segmentId: number;
        type: 'line' | 'quadratic' | 'cubic';
        points: Array<{ x: number; y: number }>;
        startNodeIndex: number;
        endNodeIndex: number;
        controlNodeIndices: number[];
        runStartNodeIndex: number;
        runEndNodeIndex: number;
        runControlNodeIndices: number[];
        segmentIndexInRun: number;
        wrapsAround: boolean;
    }> {
        return buildPathSegmentDescriptors(pathData).map((segment) => ({
            ...segment,
            points: segment.points.map((point) => ({
                x: point.x,
                y: point.y
            }))
        }));
    }

    private static boundsFromSegments(
        segments: Array<{
            points: Array<{ x: number; y: number }>;
            type: 'line' | 'quadratic' | 'cubic';
        }>
    ): GlyphBounds | null {
        let minX = Infinity;
        let minY = Infinity;
        let maxX = -Infinity;
        let maxY = -Infinity;

        const includePoint = (x: number, y: number) => {
            minX = Math.min(minX, x);
            minY = Math.min(minY, y);
            maxX = Math.max(maxX, x);
            maxY = Math.max(maxY, y);
        };

        for (const segment of segments) {
            if (
                !segment ||
                !Array.isArray(segment.points) ||
                segment.points.length < 2
            ) {
                continue;
            }

            if (segment.type === 'line' || segment.points.length < 3) {
                for (const point of segment.points) {
                    includePoint(point.x, point.y);
                }
                continue;
            }

            try {
                const bbox = new Bezier(segment.points).bbox();
                includePoint(bbox.x.min, bbox.y.min);
                includePoint(bbox.x.max, bbox.y.max);
            } catch {
                for (const point of segment.points) {
                    includePoint(point.x, point.y);
                }
            }
        }

        return boundsFromMinMax(minX, minY, maxX, maxY);
    }

    static calculatePathBounds(pathData: {
        nodes?: Unsafe[];
        closed?: boolean;
    }): GlyphBounds | null {
        return calculateGlyphPathBounds(pathData);
    }

    static calculateShapeBounds(
        shapes: Unsafe[] | undefined,
        parentTransform: number[] = [1, 0, 0, 1, 0, 0]
    ): GlyphBounds | null {
        return calculateGlyphShapeBounds(shapes, parentTransform);
    }

    static calculateSvgPathBounds(pathData: string): GlyphBounds | null {
        if (!pathData) {
            return null;
        }

        const tokens = pathData.match(/[MLCQZ]|-?\d*\.?\d+(?:e[-+]?\d+)?/gi);
        if (!tokens) {
            return null;
        }

        const isCommand = (token: string): boolean => /^[MLCQZ]$/i.test(token);
        const readNumber = (index: number): number | null => {
            if (index >= tokens.length || isCommand(tokens[index])) {
                return null;
            }
            const value = Number.parseFloat(tokens[index]);
            return Number.isFinite(value) ? value : null;
        };

        const segments: Array<{
            points: Array<{ x: number; y: number }>;
            type: 'line' | 'quadratic' | 'cubic';
        }> = [];
        let currentPoint: { x: number; y: number } | null = null;
        let subpathStart: { x: number; y: number } | null = null;

        let index = 0;
        const readSegments = (
            type: 'line' | 'quadratic' | 'cubic',
            pointCount: number
        ): void => {
            while (index < tokens.length && !isCommand(tokens[index])) {
                if (currentPoint === null) {
                    break;
                }
                const points: Array<{ x: number; y: number }> = [currentPoint];
                let valid = true;
                for (let p = 0; p < pointCount; p++) {
                    const px = readNumber(index + p * 2);
                    const py = readNumber(index + p * 2 + 1);
                    if (px === null || py === null) {
                        valid = false;
                        break;
                    }
                    points.push({ x: px, y: py });
                }
                if (!valid) {
                    break;
                }
                segments.push({ type, points });
                currentPoint = points[points.length - 1];
                index += pointCount * 2;
            }
        };

        while (index < tokens.length) {
            const command = tokens[index++].toUpperCase();

            if (command === 'M') {
                const x = readNumber(index);
                const y = readNumber(index + 1);
                if (x === null || y === null) {
                    break;
                }
                currentPoint = { x, y };
                subpathStart = { x, y };
                index += 2;
                readSegments('line', 1);
                continue;
            }

            if (command === 'L') {
                readSegments('line', 1);
                continue;
            }

            if (command === 'Q') {
                readSegments('quadratic', 2);
                continue;
            }

            if (command === 'C') {
                readSegments('cubic', 3);
                continue;
            }

            if (
                command === 'Z' &&
                currentPoint &&
                subpathStart &&
                (currentPoint.x !== subpathStart.x ||
                    currentPoint.y !== subpathStart.y)
            ) {
                segments.push({
                    type: 'line',
                    points: [currentPoint, subpathStart]
                });
                currentPoint = subpathStart;
            }
        }

        return Drawing.boundsFromSegments(segments);
    }

    /**
     * Flatten all components in the drawing to paths with their transforms applied
     * This recursively processes nested components to arbitrary depth
     * @param drawingData - Raw drawing data object
     * @param font - Font object for looking up component references
     * @returns Array of flattened path data objects with transformed coordinates
     */
    private static flattenComponents(
        drawingData: Unsafe,
        font?: Font,
        stationId?: string,
        matchingSource?: Drawing
    ): Babelfont.Path[] {
        return flattenShapesToPaths(
            drawingData?.shapes,
            createIdentityAffine(),
            {
                resolveComponentShapes: componentShapeResolver(
                    matchingSource,
                    font,
                    stationId
                )
            }
        );
    }

    /**
     * Get only direct paths in this drawing (no components)
     * @returns Array of path data objects from shapes that are paths
     */
    private getDirectPaths(): Babelfont.Path[] {
        const paths: Babelfont.Path[] = [];

        if (!this.shapes) return paths;

        for (const shape of this.shapes) {
            if (shape.isPath()) {
                const pathData = shape.asPath().toJSON();
                paths.push(pathData as Babelfont.Path);
            }
        }

        return paths;
    }

    /**
     * Get all paths in this drawing including transformed paths from components (recursively flattened)
     * @returns Array of path data objects with all components resolved to transformed paths
     */
    getAllPaths(): Babelfont.Path[] {
        const paths: Babelfont.Path[] = [];

        if (!this.shapes) {
            return paths;
        }

        for (const shape of this.shapes) {
            if (shape.isPath()) {
                // Add direct path
                const pathData = shape.asPath().toJSON();
                paths.push(pathData as Babelfont.Path);
            } else if (shape.isComponent()) {
                // Get transformed paths from component recursively
                const component = shape.asComponent();
                const componentPaths = component.getTransformedPaths();
                paths.push(...componentPaths);
            }
        }

        return paths;
    }

    /**
     * Calculate bounding box for drawing data
     * @param drawingData - Raw drawing data object
     * @param includeAnchors - If true, include anchors in the bounding box calculation (default: false)
     * @param font - Font object for component lookup (optional)
     * @param stationId - Station ID for finding matching component drawings (optional)
     * @param matchingSource - Drawing whose designspace location selects component drawings
     * @returns Bounding box {minX, minY, maxX, maxY, width, height} or null if no geometry
     */
    static calculateBoundingBox(
        drawingData: Unsafe,
        includeAnchors: boolean = false,
        font?: Font,
        stationId?: string,
        matchingSource?: Drawing
    ): GlyphBounds | null {
        let bounds = null;

        // Get all paths (we need to use the static flattenComponents for compatibility)
        // since we're working with raw drawing data, not a Drawing instance
        const paths = Drawing.flattenComponents(
            drawingData,
            font,
            stationId,
            matchingSource
        );

        // Process all paths
        for (const path of paths) {
            const pathBounds = Drawing.calculatePathBounds(path);
            if (pathBounds) {
                bounds = bounds
                    ? {
                          minX: Math.min(bounds.minX, pathBounds.minX),
                          minY: Math.min(bounds.minY, pathBounds.minY),
                          maxX: Math.max(bounds.maxX, pathBounds.maxX),
                          maxY: Math.max(bounds.maxY, pathBounds.maxY),
                          width: 0,
                          height: 0
                      }
                    : { ...pathBounds };
            }
        }

        // Include anchors in bounding box if requested
        if (includeAnchors && drawingData.anchors) {
            for (const anchor of drawingData.anchors) {
                bounds = bounds
                    ? {
                          minX: Math.min(bounds.minX, anchor.x),
                          minY: Math.min(bounds.minY, anchor.y),
                          maxX: Math.max(bounds.maxX, anchor.x),
                          maxY: Math.max(bounds.maxY, anchor.y),
                          width: 0,
                          height: 0
                      }
                    : {
                          minX: anchor.x,
                          minY: anchor.y,
                          maxX: anchor.x,
                          maxY: anchor.y,
                          width: 0,
                          height: 0
                      };
            }
        }

        if (!bounds) {
            // Distinguish "genuinely empty" (space) from "geometry present but
            // unreadable". The advance-shaped fallback below is correct only for
            // the former; for the latter it masquerades as valid ink bounds and
            // makes every sidebearing read return 0.
            const hasPathGeometry =
                Array.isArray(drawingData.shapes) &&
                drawingData.shapes.some((shape: Unsafe) => {
                    if (!shape || typeof shape !== 'object') return false;
                    const record = shape as Record<string, Unsafe>;
                    const pathRecord = (record.Path ??
                        record.Contour ??
                        record) as Record<string, Unsafe>;
                    const nodes = pathRecord?.nodes;
                    return Array.isArray(nodes) && nodes.length > 0;
                });
            if (hasPathGeometry) {
                console.warn(
                    '[Drawing] Bounding box could not be measured despite present ' +
                        'path geometry. Falling back to advance-shaped bounds; ' +
                        'sidebearing reads from this drawing are not trustworthy.',
                    {
                        width: drawingData.width,
                        shapeCount: drawingData.shapes?.length
                    }
                );
            }

            // No points found (e.g., space character) - use glyph width from drawing data
            // Create a small bbox: 10 units high, centered on baseline, as wide as the glyph
            const glyphWidth = drawingData.width;
            // A drawing without a finite width is broken; its bounds are
            // not invented.
            assertFiniteDrawingMetric('width', glyphWidth);
            const height = 10;

            return {
                minX: 0,
                minY: -height / 2,
                maxX: glyphWidth,
                maxY: height / 2,
                width: glyphWidth,
                height: height
            };
        }

        return {
            minX: bounds.minX,
            minY: bounds.minY,
            maxX: bounds.maxX,
            maxY: bounds.maxY,
            width: bounds.maxX - bounds.minX,
            height: bounds.maxY - bounds.minY
        };
    }

    /**
     * Calculate bounding box for this drawing
     * @param includeAnchors - If true, include anchors in the bounding box calculation (default: false)
     * @returns Bounding box {minX, minY, maxX, maxY, width, height} or null if no geometry
     */
    getBoundingBox(includeAnchors: boolean = false): GlyphBounds | null {
        const addr = this._getRustDocAddress();
        if (addr && !this._virtualBackgroundOwner) {
            const raw = getRustDocBackend().doc_drawing_bounds(
                addr.handle,
                addr.glyphIdx,
                addr.layerIdx,
                includeAnchors
            );
            if (raw.length === 4) {
                return {
                    minX: raw[0],
                    minY: raw[1],
                    maxX: raw[2],
                    maxY: raw[3],
                    width: raw[2] - raw[0],
                    height: raw[3] - raw[1]
                };
            }
        }
        // Navigate up to Font to enable component lookup
        const glyph = this.parent() as Glyph;
        const font = glyph ? (glyph.parent() as Font) : undefined;

        const matchingSource = this.getComponentResolutionDrawing();
        return Drawing.calculateBoundingBox(
            this.data,
            includeAnchors,
            font,
            matchingSource.getStationId(),
            matchingSource
        );
    }

    /**
     * Intersections of a line segment with already-flattened paths.
     * Points are sorted by t along the line (0 at p1, 1 at p2).
     */
    static intersectPathsWithLine(
        paths: Array<{ nodes?: Unsafe[]; closed?: boolean }>,
        p1: { x: number; y: number },
        p2: { x: number; y: number }
    ): Array<{ x: number; y: number; t: number }> {
        const intersections: Array<{ x: number; y: number; t: number }> = [];
        const line = {
            p1: { x: p1.x, y: p1.y },
            p2: { x: p2.x, y: p2.y }
        };

        // Process each path
        for (const path of paths) {
            if (!path.nodes || !Array.isArray(path.nodes)) continue;

            // Use the reusable segment processor
            const segments = Drawing.processPathSegments({
                nodes: path.nodes,
                closed: path.closed
            });

            // Process each segment
            for (const segment of segments) {
                // Validate segment points before creating Bezier
                if (
                    !segment ||
                    !segment.points ||
                    !Array.isArray(segment.points) ||
                    segment.points.length < 2
                ) {
                    continue;
                }

                // Check all points are valid
                let allPointsValid = true;
                for (const pt of segment.points) {
                    if (
                        !pt ||
                        typeof pt.x !== 'number' ||
                        typeof pt.y !== 'number'
                    ) {
                        allPointsValid = false;
                        break;
                    }
                }

                if (!allPointsValid) {
                    continue;
                }

                try {
                    // Handle line-line intersection manually (bezier-js doesn't detect these reliably)
                    if (
                        segment.type === 'line' &&
                        segment.points.length === 2
                    ) {
                        const s1 = segment.points[0];
                        const s2 = segment.points[1];

                        // Line-line intersection formula
                        // Line 1 (segment): s1 to s2
                        // Line 2 (test line): p1 to p2
                        const denom =
                            (p2.y - p1.y) * (s2.x - s1.x) -
                            (p2.x - p1.x) * (s2.y - s1.y);

                        // Check if lines are parallel (or coincident)
                        if (Math.abs(denom) > 1e-10) {
                            const ua =
                                ((p2.x - p1.x) * (s1.y - p1.y) -
                                    (p2.y - p1.y) * (s1.x - p1.x)) /
                                denom;
                            const ub =
                                ((s2.x - s1.x) * (s1.y - p1.y) -
                                    (s2.y - s1.y) * (s1.x - p1.x)) /
                                denom;

                            // Check if intersection is within both line segments (0 <= t <= 1)
                            if (ua >= 0 && ua <= 1 && ub >= 0 && ub <= 1) {
                                const point = {
                                    x: s1.x + ua * (s2.x - s1.x),
                                    y: s1.y + ua * (s2.y - s1.y)
                                };

                                intersections.push({
                                    x: point.x,
                                    y: point.y,
                                    t: ub // t on the test line
                                });
                            }
                        }

                        // Skip bezier-js for line segments
                        continue;
                    }

                    // Create Bezier curve from segment points
                    const curve = new Bezier(segment.points);

                    // Find intersections between this curve segment and the line
                    const curveIntersections = curve.intersects(line as Unsafe);

                    if (Array.isArray(curveIntersections)) {
                        for (const result of curveIntersections) {
                            let point: { x: number; y: number };
                            let tOnLine: number;

                            if (typeof result === 'string') {
                                // Format: "t1/t2" where t1 is t on curve, t2 is t on line
                                const parts = result.split('/');
                                tOnLine = parseFloat(parts[1]);
                                point = {
                                    x: p1.x + tOnLine * (p2.x - p1.x),
                                    y: p1.y + tOnLine * (p2.y - p1.y)
                                };
                            } else {
                                // Single number
                                // For line-line intersections, this is t on the line being tested
                                // For curve-line intersections, this is t on the curve
                                if (segment.type === 'line') {
                                    // Line-line intersection: result is t on the line being tested
                                    tOnLine = result;
                                    point = {
                                        x: p1.x + tOnLine * (p2.x - p1.x),
                                        y: p1.y + tOnLine * (p2.y - p1.y)
                                    };
                                } else {
                                    // Curve-line intersection: result is t on the curve
                                    // Get the point on the curve at this t value
                                    const curvePoint = curve.get(result);
                                    point = {
                                        x: curvePoint.x,
                                        y: curvePoint.y
                                    };

                                    // Calculate t on the line
                                    // For horizontal line: t = (x - x1) / (x2 - x1)
                                    // For vertical line: t = (y - y1) / (y2 - y1)
                                    if (
                                        Math.abs(p2.x - p1.x) >
                                        Math.abs(p2.y - p1.y)
                                    ) {
                                        // More horizontal than vertical
                                        tOnLine =
                                            (point.x - p1.x) / (p2.x - p1.x);
                                    } else {
                                        // More vertical than horizontal
                                        tOnLine =
                                            (point.y - p1.y) / (p2.y - p1.y);
                                    }
                                }
                            }

                            intersections.push({
                                x: point.x,
                                y: point.y,
                                t: tOnLine
                            });
                        }
                    }
                } catch (e) {
                    // Skip segments that cause errors
                    continue;
                }
            }
        }

        // Remove duplicate intersections (can occur when paths share exact endpoints)
        const uniqueIntersections: Array<{ x: number; y: number; t: number }> =
            [];
        for (const intersection of intersections) {
            const isDuplicate = uniqueIntersections.some(
                (existing) =>
                    Math.abs(existing.x - intersection.x) < 0.001 &&
                    Math.abs(existing.y - intersection.y) < 0.001 &&
                    Math.abs(existing.t - intersection.t) < 0.001
            );
            if (!isDuplicate) {
                uniqueIntersections.push(intersection);
            }
        }

        // Sort intersections by t parameter (distance along line from p1)
        uniqueIntersections.sort((a, b) => a.t - b.t);

        return uniqueIntersections;
    }

    /**
     * Calculate intersections between a line segment and all paths in this drawing
     * @param p1 - First point {x, y} of the line segment
     * @param p2 - Second point {x, y} of the line segment
     * @param includeComponents - If true, include component paths (default: false)
     * @returns Array of intersection points sorted by distance from p1, each with {x, y, t} where t is the parameter along the line (0 at p1, 1 at p2)
     */
    getIntersectionsOnLine(
        p1: { x: number; y: number },
        p2: { x: number; y: number },
        includeComponents: boolean = false
    ): Array<{ x: number; y: number; t: number }> {
        const paths = includeComponents
            ? this.getAllPaths()
            : this.getDirectPaths();
        return Drawing.intersectPathsWithLine(paths, p1, p2);
    }

    /**
     * Calculate sidebearings at a given Y height by measuring distance from glyph edges to first/last outline intersections
     * @param y - Y coordinate at which to measure
     * @returns Object with left and right sidebearing distances, or null if no intersections found at this height. Negative values indicate outline extends beyond glyph edges.
     */
    getSidebearingsAtHeight(y: number): {
        left: number;
        right: number;
    } | null {
        const glyphWidth = this.width;

        // Define horizontal line extending far beyond glyph bounds
        const lineP1 = { x: -10000, y: y };
        const lineP2 = { x: glyphWidth + 10000, y: y };

        // Use existing getIntersectionsOnLine method with components included
        const intersections = this.getIntersectionsOnLine(lineP1, lineP2, true);

        if (intersections.length === 0) {
            return null;
        }

        // Sort by X coordinate
        intersections.sort((a, b) => a.x - b.x);

        const firstIntersection = intersections[0];
        const lastIntersection = intersections[intersections.length - 1];

        // Calculate distances from glyph edges
        const leftSidebearing = firstIntersection.x - 0;
        const rightSidebearing = glyphWidth - lastIntersection.x;

        return {
            left: leftSidebearing,
            right: rightSidebearing
        };
    }

    /**
     * Background drawings resolve component references through their partner
     * foreground drawing so painted geometry matches that foreground's
     * station-bound neighbour on the referenced glyph.
     */
    private getComponentResolutionDrawing(): Drawing {
        if (!this.is_background) {
            return this;
        }
        const partner = this.backgroundDrawing;
        return partner && !partner.is_background ? partner : this;
    }

    /**
     * Find the exact matching stored drawing on another glyph for this drawing's
     * effective designspace location.
     * Background drawings resolve through their partner foreground drawing.
     */
    getMatchingDrawingOnGlyph(glyphName: string): Drawing | undefined {
        const source = this.getComponentResolutionDrawing();
        if (source !== this) {
            return source.getMatchingDrawingOnGlyph(glyphName);
        }

        const font = this.getFont();
        if (!font) {
            return undefined;
        }

        const targetGlyph = font.findGlyph(glyphName);
        if (!targetGlyph || !targetGlyph.drawings) {
            return undefined;
        }

        const designspaceLocation = this.getEffectiveDesignspaceLocation();
        if (!designspaceLocation) {
            // Axeless single-station fonts have no designspace coordinates;
            // match DefaultForMaster drawings by station id.
            const stationId = this.getStationId();
            if (stationId && this.station?.type === 'DefaultForMaster') {
                return targetGlyph.drawings.find(
                    (drawing) =>
                        drawing.station?.type === 'DefaultForMaster' &&
                        drawing.getStationId() === stationId
                );
            }
            return undefined;
        }

        for (const drawing of targetGlyph.drawings) {
            if (
                designspaceLocationsMatch(
                    designspaceLocation,
                    drawing.getEffectiveDesignspaceLocation(),
                    (font.axes || []).map((axis) => axis.tag)
                )
            ) {
                return drawing;
            }
        }

        return undefined;
    }

    /**
     * Returns a normalized outline-compatibility fingerprint for this drawing.
     * The fingerprint includes components, paths, and anchors, with anchors
     * sorted by name and guides excluded.
     */
    get fingerprint(): string {
        return computeDrawingFingerprintFromJson(this.data) ?? '';
    }

    /**
     * Internal helper for multi-drawing editing workflows.
     * Returns sibling drawings on the same glyph that are currently linked and
     * structurally compatible with this drawing via matching fingerprints.
     */
    _getLinkedDrawings(): Drawing[] {
        const glyph = this.parent() as Glyph | null;
        if (!glyph || this.is_background || !this.linked) {
            return [];
        }

        let candidates: Drawing[];
        if (this.isVariationDrawing()) {
            const owningVariation = (glyph.featureVariations || []).find(
                (variation) =>
                    variation.drawings.some((drawing) =>
                        areSameModelObject(drawing, this)
                    )
            );
            candidates = owningVariation ? [...owningVariation.drawings] : [];
        } else {
            candidates = [...(glyph.drawings || [])];
            const layersData = glyph.toJSON()?.layers;
            if (Array.isArray(layersData)) {
                const seenData = new Set<object>(
                    candidates.map((drawing) => drawing.data)
                );
                for (let index = 0; index < layersData.length; index++) {
                    const layer = layersData[index];
                    if (
                        !layer ||
                        seenData.has(layer) ||
                        layer.is_background ||
                        isFeatureVariationLayer(layer)
                    ) {
                        continue;
                    }
                    candidates.push(new Drawing(layersData, index, glyph));
                }
            }
        }

        const referenceFingerprint = this.fingerprint;
        const linkedDrawings = candidates.filter(
            (drawing) =>
                !areSameModelObject(drawing, this) &&
                !drawing.is_background &&
                drawing.linked !== false &&
                drawing.fingerprint === referenceFingerprint
        );

        return getReadOnlyCollectionValue(
            linkedDrawings,
            'Drawing._getLinkedDrawings() returns a read-only collection view.'
        );
    }

    get [Symbol.toStringTag](): string {
        return 'Drawing';
    }

    toString(): string {
        const stationId = this.getStationId() || 'none';
        const shapesCount = this.shapes?.length || 0;
        return `<Drawing width=${this.width} station="${stationId}" shapes=${shapesCount}>`;
    }
}

function getAppliedMetricsKeySidebearing(
    drawing: Drawing,
    side: SidebearingSide,
    resolution: MetricsKeyResolution
): { value: number | null; error: string | null } {
    if (resolution.error || resolution.value === null) {
        return {
            value: null,
            error: resolution.error ?? 'Invalid metrics-key calculation'
        };
    }

    const font = (drawing.parent() as Glyph | undefined)?.parent() as
        Font | undefined;
    if (!font || !resolution.input) {
        return { value: resolution.value, error: null };
    }

    const parsed = parseMetricsKey(font, resolution.input);
    if (
        'error' in parsed ||
        parsed.kind !== 'reference' ||
        parsed.offsetY === null
    ) {
        return { value: resolution.value, error: null };
    }

    const measured = drawing.getSidebearingsAtHeight(parsed.offsetY);
    if (!measured) {
        return {
            value: null,
            error: `Could not measure current sidebearings at height ${parsed.offsetY}`
        };
    }

    const measuredSidebearing =
        side === 'left' ? measured.left : measured.right;
    const directSidebearing = side === 'left' ? drawing.lsb : drawing.rsb;

    return {
        value: roundMetricValue(
            directSidebearing + (resolution.value - measuredSidebearing)
        ),
        error: null
    };
}

/**
 * Glyph in the font
 */
const GLYPHS_FEATURE_VARIATION_ATTRIBUTES_KEY =
    FEATURE_VARIATION_ATTRIBUTES_KEY;

/** A variation drawing's family key: its axis rules, keys sorted; else null. */
function canonicalizeFeatureVariationAxisRules(
    drawing: Babelfont.Layer
): string | null {
    const axisRules = featureVariationAxisRules(drawing);
    return axisRules ? canonicalAxisRulesKey(axisRules) : null;
}

/** A family key for these axis rules (keys sorted); null when not an array. */
function canonicalAxisRulesKey(axisRules: unknown): string | null {
    if (!Array.isArray(axisRules)) {
        return null;
    }
    const normalize = (value: Unsafe): Unsafe => {
        if (Array.isArray(value)) {
            return value.map(normalize);
        }
        if (value && typeof value === 'object') {
            return Object.fromEntries(
                Object.keys(value)
                    .sort()
                    .map((key) => [key, normalize(value[key])])
            );
        }
        return value;
    };

    return JSON.stringify(normalize(axisRules));
}

function glyphTreeHasSubtraction(
    glyph: Glyph,
    visiting: Set<string> = new Set()
): boolean {
    const glyphName = glyph?.name;
    if (!glyphName || visiting.has(glyphName)) {
        return false;
    }
    visiting.add(glyphName);
    const font = glyph.parent();
    for (const drawing of glyph.drawings || []) {
        if (!drawing || drawing.is_background) {
            continue;
        }
        for (const shape of drawing.shapes || []) {
            if (shape.isPath?.() && shape.asPath().isSubtraction) {
                return true;
            }
            if (shape.isComponent?.()) {
                const reference = shape.asComponent().reference;
                const referenced =
                    font && typeof font.findGlyph === 'function'
                        ? font.findGlyph(reference)
                        : null;
                if (
                    referenced &&
                    glyphTreeHasSubtraction(referenced, visiting)
                ) {
                    return true;
                }
            }
        }
    }
    return false;
}

function glyphBooleanSourceKey(glyph: Glyph): string {
    const parts: string[] = [];
    const font = glyph.parent();
    const visit = (current: Glyph, visiting: Set<string>): void => {
        if (!current?.name || visiting.has(current.name)) {
            return;
        }
        visiting.add(current.name);
        for (const drawing of current.drawings || []) {
            if (drawing.is_background) {
                continue;
            }
            parts.push(
                `${current.name}:${drawing.id || ''}:${drawing.fingerprint}`
            );
            for (const component of drawing.components || []) {
                const referenced =
                    font && typeof font.findGlyph === 'function'
                        ? font.findGlyph(component.reference)
                        : null;
                if (referenced) {
                    visit(referenced, visiting);
                }
            }
        }
    };
    visit(glyph, new Set());
    return parts.join('\n');
}

export class Glyph extends ArrayElementBase {
    private _drawingWrappers: Drawing[] | null = null;
    private _drawingWrappersReadOnly: Drawing[] | null = null;
    private _drawingWrappersLayersRef: Unsafe[] | null = null;
    private _drawingWrappersSignature: string | null = null;
    private _drawingWrappersDocRev: number = -1;

    private getGlobalSidebearingKey(side: SidebearingSide): string | undefined {
        return normalizeMetricsKeyValue(
            getModelFormatSpecific(this)?.[
                getGlyphMetricFormatSpecificKey(side)
            ] as string | undefined
        );
    }

    private setGlobalSidebearingKey(
        side: SidebearingSide,
        value: string | undefined
    ): void {
        // The metrics-key dependency graph is cached; any key write invalidates it.
        (
            this.parent() as Font | undefined
        )?.invalidateMetricsKeyDependencyEntries?.();
        setFormatSpecificKey(
            this,
            getGlyphMetricFormatSpecificKey(side),
            value
        );
    }

    get leftMetricsKey(): string | undefined {
        return this.getGlobalSidebearingKey('left');
    }

    set leftMetricsKey(value: string | undefined) {
        assertModelMutationAllowed();
        this.setGlobalSidebearingKey('left', normalizeMetricsKeyValue(value));
    }

    get rightMetricsKey(): string | undefined {
        return this.getGlobalSidebearingKey('right');
    }

    set rightMetricsKey(value: string | undefined) {
        assertModelMutationAllowed();
        this.setGlobalSidebearingKey('right', normalizeMetricsKeyValue(value));
    }

    getPathSegment(): (string | number)[] {
        return ['glyphs', this.data.name || ''];
    }

    private createUniqueDrawingId(requestedDrawingId?: string | null): string {
        const existingIds = new Set(
            (this.data.layers || [])
                .map((drawing: Unsafe) => drawing.id)
                .filter((id: Unsafe) => id)
        );
        if (
            requestedDrawingId &&
            typeof requestedDrawingId === 'string' &&
            !existingIds.has(requestedDrawingId)
        ) {
            return requestedDrawingId;
        }

        let drawingId: string;
        do {
            drawingId = crypto.randomUUID();
        } while (existingIds.has(drawingId));
        return drawingId;
    }

    private appendRawDrawing(drawingData: Babelfont.Layer): Drawing {
        assertModelMutationAllowed();
        assertDrawingIdentityForWrite(
            drawingData,
            `adding a drawing to glyph “${this.data.name}”`
        );
        const hadLayers = Array.isArray(this.data.layers);
        if (!this.data.layers) {
            this.data.layers = [];
        }
        assertModelMutationAllowed();
        this.data.layers.push(drawingData);
        this._drawingWrappers = null;
        const index = this.data.layers.length - 1;
        try {
            recordAddAndMarkDirty(
                [...this.getPath(), 'layers', drawingData.id || index],
                drawingData,
                this
            );
        } catch (error) {
            this.data.layers.splice(index, 1);
            if (!hadLayers) {
                delete this.data.layers;
            }
            this._drawingWrappers = null;
            throw error;
        }
        return new Drawing(this.data.layers, index, this);
    }

    getFeatureVariationDrawingEntries(
        familyId?: string
    ): Array<{ familyId: string; drawing: Drawing }> {
        if (!this.data.layers) {
            return [];
        }

        return this.data.layers.flatMap(
            (drawingData: Unsafe, index: number) => {
                const resolvedFamilyId =
                    canonicalizeFeatureVariationAxisRules(drawingData);
                if (
                    !resolvedFamilyId ||
                    (familyId && familyId !== resolvedFamilyId)
                ) {
                    return [];
                }
                return [
                    {
                        familyId: resolvedFamilyId,
                        drawing: new Drawing(this.data.layers!, index, this)
                    }
                ];
            }
        );
    }

    /**
     * Synthetic, authorable views over this glyph's raw Glyphs feature-variation drawings.
     */
    get featureVariations(): FeatureVariationGlyph[] {
        const familyIds = new Set(
            this.getFeatureVariationDrawingEntries().map(
                (entry) => entry.familyId
            )
        );
        return getReadOnlyCollectionValue(
            Array.from(
                familyIds,
                (familyId) => new FeatureVariationGlyph(this, familyId)
            ),
            'Glyph.featureVariations is a read-only collection view. Use addFeatureVariation() or removeFeatureVariation() for structural edits.'
        );
    }

    /**
     * Create one associated feature-variation drawing for every base drawing,
     * copying each drawing's materialized background when present.
     */
    addFeatureVariation(
        axisRules: FeatureVariationAxisRule[]
    ): FeatureVariationGlyph {
        assertModelMutationAllowed();
        const familyId = canonicalAxisRulesKey(axisRules);
        if (!familyId) {
            throw new Error('Variation axisRules must be an array.');
        }
        if (this.getFeatureVariationDrawingEntries(familyId).length > 0) {
            throw new Error(
                'A variation with these axis rules already exists.'
            );
        }

        const baseDrawings = (this.data.layers || []).filter(
            (drawingData: Unsafe) => {
                const station = drawingData.master as Unsafe;
                return (
                    !drawingData.is_background &&
                    station &&
                    typeof station === 'object' &&
                    station.type === 'DefaultForMaster'
                );
            }
        );
        if (baseDrawings.length === 0) {
            throw new Error(
                'Variations require at least one drawing at a station.'
            );
        }

        return withBridgeTransaction(
            'Add variation',
            'feature-code',
            'feature',
            () => {
                for (const baseDrawing of baseDrawings) {
                    const stationId = (baseDrawing.master as Unsafe).master;
                    const drawingData = cloneForHistory(
                        baseDrawing
                    ) as Babelfont.Layer;
                    const baseBackgroundDrawing =
                        baseDrawing.background_layer_id
                            ? this.data.layers?.find(
                                  (candidate: Unsafe) =>
                                      candidate.id ===
                                          baseDrawing.background_layer_id &&
                                      candidate.is_background
                              )
                            : undefined;
                    drawingData.id = this.createUniqueDrawingId();
                    drawingData.master = {
                        type: 'AssociatedWithMaster',
                        master: stationId
                    } as Babelfont.LayerType;
                    delete drawingData.location;
                    delete drawingData.is_background;
                    delete drawingData.background_layer_id;
                    const attributes =
                        drawingData.format_specific?.[
                            GLYPHS_FEATURE_VARIATION_ATTRIBUTES_KEY
                        ];
                    drawingData.format_specific = {
                        ...(drawingData.format_specific || {}),
                        [GLYPHS_FEATURE_VARIATION_ATTRIBUTES_KEY]: {
                            ...(attributes &&
                            typeof attributes === 'object' &&
                            !Array.isArray(attributes)
                                ? cloneForHistory(attributes)
                                : {}),
                            axisRules: cloneForHistory(axisRules)
                        }
                    };

                    if (baseBackgroundDrawing) {
                        const backgroundDrawingData = cloneForHistory(
                            baseBackgroundDrawing
                        ) as Babelfont.Layer;
                        backgroundDrawingData.id = this.createUniqueDrawingId();
                        backgroundDrawingData.master = cloneForHistory(
                            drawingData.master
                        );
                        delete backgroundDrawingData.location;
                        backgroundDrawingData.is_background = true;
                        backgroundDrawingData.background_layer_id =
                            drawingData.id;
                        drawingData.background_layer_id =
                            backgroundDrawingData.id;
                        this.appendRawDrawing(drawingData);
                        this.appendRawDrawing(backgroundDrawingData);
                        continue;
                    }

                    this.appendRawDrawing(drawingData);
                }

                return new FeatureVariationGlyph(this, familyId);
            },
            this
        );
    }

    /**
     * Delete every raw drawing belonging to a feature-variation family.
     */
    removeFeatureVariation(
        featureVariation: FeatureVariationGlyph | string
    ): void {
        assertModelMutationAllowed();
        const familyId =
            typeof featureVariation === 'string'
                ? featureVariation
                : featureVariation.id;
        withBridgeTransaction(
            'Remove variation',
            'feature-code',
            'feature',
            () => {
                const drawingIds = this.getFeatureVariationDrawingEntries(
                    familyId
                )
                    .flatMap((entry) => [
                        entry.drawing.id,
                        entry.drawing.background_drawing_id
                    ])
                    .filter((drawingId): drawingId is string => !!drawingId);
                for (const drawingId of drawingIds) {
                    this.removeDrawingById(drawingId);
                }
            },
            this
        );
    }

    private static readonly BUILTIN_CATEGORIES = new Set([
        'Base',
        'Mark',
        'Unknown',
        'Ligature'
    ]);

    static normalizeCategory(
        value: Babelfont.GlyphCategory | string | undefined
    ): Babelfont.GlyphCategory {
        if (
            typeof value === 'object' &&
            value !== null &&
            'Custom' in value &&
            typeof (value as { Custom?: Unsafe }).Custom === 'string'
        ) {
            return value as Babelfont.GlyphCategory;
        }

        if (typeof value === 'string') {
            return Glyph.BUILTIN_CATEGORIES.has(value)
                ? (value as Babelfont.GlyphCategory)
                : { Custom: value };
        }

        return 'Unknown';
    }

    private getDrawingIdentifier(drawing: Drawing): string {
        return drawing.id || drawing.station?.master || '[Unsafe-layer]';
    }

    get name(): string {
        return this.data.name;
    }

    get id(): string {
        if (typeof this.data.id !== 'string' || !this.data.id) {
            this.data.id = generateStableId();
        }
        return this.data.id;
    }

    set name(value: string) {
        assertModelMutationAllowed();
        const old = this.data.name;
        this.data.name = value;
        // Invalidate caches that key on glyph names (e.g. metrics-key prefix
        // lookup table and reverse component index).
        const font = this.parent() as Font | null;
        if (
            font &&
            typeof font.invalidateReverseComponentIndex === 'function'
        ) {
            font.invalidateReverseComponentIndex();
        }
        try {
            recordAndMarkDirty(this, 'name', old, value);
        } catch (error) {
            this.data.name = old;
            if (
                font &&
                typeof font.invalidateReverseComponentIndex === 'function'
            ) {
                font.invalidateReverseComponentIndex();
            }
            throw error;
        }
    }

    get production_name(): string | undefined {
        return this.data.production_name;
    }

    set production_name(value: string | undefined) {
        this._setDataProp('production_name', value);
    }

    get category(): Babelfont.GlyphCategory {
        return getLiveMutableValue(
            this,
            'category',
            Glyph.normalizeCategory(this.data.category),
            () => Glyph.normalizeCategory(this.data.category)
        );
    }

    set category(value: Babelfont.GlyphCategory | string) {
        this._setDataProp('category', Glyph.normalizeCategory(value));
    }

    get codepoints(): number[] | undefined {
        return this._getLiveProp('codepoints');
    }

    set codepoints(value: number[] | undefined) {
        this._setDataProp('codepoints', value);
        const font = this.parent() as Font | null;
        if (font) {
            glyphCodepointIndexCache.delete(font);
        }
    }

    /**
     * Read-only Unicode metadata from the bundled Glyph Data catalog.
     * Encoded base glyphs win over editable glyph names; dotted glyphs inherit
     * the identity of their base glyph before a name fallback is attempted.
     * A glyph with several code points (`Delta` as U+0394 and U+2206) uses
     * its first one.
     * Fields include `character`, `glyph_name`, `name`, `codepoint`,
     * `general_category`, `category`, `script`, `script_extensions`, `block`,
     * `age`, `joining_type`, `joining_group`, `decomposition`,
     * `combining_class`, `bidi_class`, `uppercase`, `lowercase`, `titlecase`.
     */
    get glyphData(): GlyphDataSearchResult | undefined {
        const font = this.parent() as Font | null;
        const baseName = this.name.split('.', 1)[0] || this.name;
        const baseGlyph =
            baseName !== this.name ? font?.findGlyph(baseName) : this;
        const target = baseGlyph || this;
        const record =
            glyphDataIndex.getGlyphDataForUnicode(
                target.codepoints?.slice(0, 1)
            ) ||
            glyphDataIndex.getGlyphDataForName(target.name) ||
            (baseGlyph
                ? undefined
                : glyphDataIndex.getGlyphDataForName(baseName));
        return record;
    }

    /**
     * Whether built-in Auto QA reports anything for this glyph, the same
     * checks as `qa` without building the messages. Read-only.
     * @example
     * if glyph.hasQaIssues:
     *     print(glyph.name)
     */
    get hasQaIssues(): boolean {
        const font = this.parent() as Font | null;
        const name = this.name;
        return (
            !!font &&
            typeof name === 'string' &&
            !!name &&
            glyphHasQaIssues(font, name)
        );
    }

    /**
     * Read-only quality-assurance messages for this glyph. Built-in Auto QA
     * plus future plugin checks. Each item is a dict with `sourceId`,
     * `severity`, `checkId`, `message`, and `messageId`. Empty when no
     * checks fire. Does not write the font.
     * @example
     * for message in glyph.qa:
     *     print(message.checkId, message.message)
     */
    get qa(): GlyphQaMessage[] {
        const font = this.parent() as Font | null;
        const name = this.name;
        const messages =
            !font || typeof name !== 'string' || !name
                ? []
                : toGlyphQaMessages(glyphQaLabels(font, name));
        return getReadOnlyCollectionValue(
            messages,
            'Glyph.qa is a read-only snapshot. It does not write the font.'
        );
    }

    /**
     * Copy computed component-stack anchors onto every foreground drawing.
     * An empty list writes every computed anchor; otherwise only the named
     * anchors that exist in the computed set are added or updated.
     * @example
     * glyph.applyComputedAnchors()
     * glyph.applyComputedAnchors(["top"])
     */
    applyComputedAnchors(anchorNames: string[] = []): boolean {
        assertModelMutationAllowed();
        return withBridgeTransaction(
            'Apply computed anchors',
            'keyboard-anchor',
            null,
            () => {
                const requestedNames = new Set(
                    (anchorNames || []).filter(
                        (name): name is string =>
                            typeof name === 'string' && name.length > 0
                    )
                );
                const applyAll = requestedNames.size === 0;
                let changed = false;

                for (const drawing of this.drawings || []) {
                    if (drawing.is_background) {
                        continue;
                    }

                    const computed = drawing.computedAnchors();
                    const names = applyAll
                        ? Object.keys(computed)
                        : [...requestedNames];
                    for (const name of names) {
                        const point = computed[name];
                        if (!point) {
                            continue;
                        }

                        const existing = drawing.findAnchor(name);
                        if (existing) {
                            if (
                                Math.abs(existing.x - point.x) >
                                    METRIC_UPDATE_EPSILON ||
                                Math.abs(existing.y - point.y) >
                                    METRIC_UPDATE_EPSILON
                            ) {
                                existing.x = point.x;
                                existing.y = point.y;
                                changed = true;
                            }
                            continue;
                        }

                        drawing.addAnchor(point.x, point.y, name);
                        changed = true;
                    }
                }

                if (changed) {
                    (
                        this.parent() as Font | undefined
                    )?.rebuildAutomaticCompositesForGlyphs(
                        new Set([this.name])
                    );
                }

                return changed;
            },
            this
        );
    }

    get drawings(): Drawing[] | undefined {
        const fontParent = this._parentObject as Font | null;
        const docHandle = fontParent?.docHandle;
        if (
            typeof docHandle === 'number' &&
            docHandle > 0 &&
            getRustDocHandle(this._parent) === docHandle
        ) {
            const backend = getRustDocBackend();
            const rev = backend.doc_revision(docHandle);
            if (
                this._drawingWrappers &&
                this._drawingWrappersReadOnly &&
                this._drawingWrappersDocRev === rev
            ) {
                return this._drawingWrappersReadOnly;
            }
            const indices = backend.doc_glyph_drawing_indices(
                docHandle,
                this._index
            );
            if (indices.length === 1 && indices[0] === -1) {
                return undefined;
            }
            if (!(indices.length === 1 && indices[0] === -2)) {
                const layersProxy = createRustDocArrayProxyAtPath<Unsafe[]>(
                    docHandle,
                    ['glyphs', this._index, 'layers']
                );
                const wrappers: Drawing[] = new Array(indices.length);
                for (let i = 0; i < indices.length; i++) {
                    wrappers[i] = new Drawing(layersProxy, indices[i], this);
                }
                const readOnly = getReadOnlyCollectionValue(
                    wrappers,
                    'Glyph.drawings is a read-only collection view. Use addDrawing() or removeDrawing() for structural edits.'
                );
                this._drawingWrappers = wrappers;
                this._drawingWrappersReadOnly = readOnly;
                this._drawingWrappersLayersRef = layersProxy;
                this._drawingWrappersSignature = null;
                this._drawingWrappersDocRev = rev;
                return readOnly;
            }
        }

        const drawingsData = this.data.layers;
        if (!drawingsData) return undefined;

        // Get font stations to filter and sort drawings
        // Navigate up to Font object via parent chain
        const font = this.parent() as Font;
        const fontStations = font?.stations;
        const sameLayersRef = (a: Unsafe[] | null, b: Unsafe[]): boolean => {
            if (a === b) return true;
            const ha = getRustDocHandle(a);
            const hb = getRustDocHandle(b);
            return ha !== null && ha === hb;
        };
        if (!fontStations || fontStations.length === 0) {
            // Fallback: return all drawings if we can't access font data
            if (
                !this._drawingWrappers ||
                !this._drawingWrappersReadOnly ||
                !sameLayersRef(this._drawingWrappersLayersRef, drawingsData) ||
                this._drawingWrappersSignature !== null ||
                this._drawingWrappers.length !== drawingsData.length
            ) {
                this._drawingWrappers = drawingsData.map(
                    (_: Unsafe, i: number) => new Drawing(drawingsData, i, this)
                );
                this._drawingWrappersReadOnly = getReadOnlyCollectionValue(
                    this._drawingWrappers,
                    'Glyph.drawings is a read-only collection view. Use addDrawing() or removeDrawing() for structural edits.'
                );
                this._drawingWrappersLayersRef = drawingsData;
                this._drawingWrappersSignature = null;
            }
            return this._drawingWrappersReadOnly!;
        }

        // Build a lightweight classification signature covering station order
        // and every mutable per-layer field that affects filtering or sorting
        // (`is_background`, `master.type`/`master.master`, `location` emptiness,
        // and feature-variation axis rules).
        let sig = '';
        for (let s = 0; s < fontStations.length; s++) {
            if (s > 0) sig += '\u0001';
            sig += fontStations[s].id;
        }
        sig += `\u0002${drawingsData.length}`;

        for (let i = 0; i < drawingsData.length; i++) {
            const drawing = drawingsData[i];
            if (!drawing) {
                sig += '\u0003-';
                continue;
            }
            const drawingId = drawing.id || '[no-drawing-id]';
            assertTaggedDrawingStation(
                drawing.master,
                `Glyph#${this.name}.${drawingId}`
            );
            const isBg = drawing.is_background ? 'B' : '';
            const isFv = canonicalizeFeatureVariationAxisRules(drawing)
                ? 'V'
                : '';
            const masterObj =
                drawing.master && typeof drawing.master === 'object'
                    ? (drawing.master as Unsafe)
                    : null;
            const mType =
                masterObj && 'type' in masterObj ? String(masterObj.type) : '';
            const mId =
                masterObj && 'type' in masterObj
                    ? String(masterObj.master || '')
                    : String(drawing._station || drawing.id || '');
            let hasLoc = '';
            if (drawing.location) {
                for (const _ in drawing.location) {
                    if (
                        Object.prototype.hasOwnProperty.call(
                            drawing.location,
                            _
                        )
                    ) {
                        hasLoc = 'L';
                        break;
                    }
                }
            }
            sig += `\u0003${isBg}${isFv}:${mType}:${mId}:${hasLoc}`;
        }

        if (
            this._drawingWrappers &&
            this._drawingWrappersReadOnly &&
            sameLayersRef(this._drawingWrappersLayersRef, drawingsData) &&
            this._drawingWrappersSignature === sig
        ) {
            return this._drawingWrappersReadOnly!;
        }

        // Filter: foreground drawings that are either
        // - default drawings for their station, or
        // - free drawings (AssociatedWithMaster + non-empty location)
        const stationIds = new Set(fontStations.map((m: Station) => m.id));
        const filteredIndices: number[] = [];

        for (let i = 0; i < drawingsData.length; i++) {
            const drawing = drawingsData[i];
            if (!drawing) {
                continue;
            }

            // Skip background drawings
            if (drawing.is_background) continue;

            // Feature-variation drawings are exposed through featureVariations,
            // including their variation-owned free drawings.
            if (canonicalizeFeatureVariationAxisRules(drawing)) continue;

            const isDefaultDrawing =
                drawing.master &&
                typeof drawing.master === 'object' &&
                'type' in drawing.master &&
                drawing.master.type === 'DefaultForMaster';

            const isAssociatedDrawing =
                drawing.master &&
                typeof drawing.master === 'object' &&
                'type' in drawing.master &&
                drawing.master.type === 'AssociatedWithMaster';

            const hasBraceLocation =
                !!drawing.location && Object.keys(drawing.location).length > 0;

            if (
                !isDefaultDrawing &&
                !(isAssociatedDrawing && hasBraceLocation)
            ) {
                continue;
            }

            let stationId: string | undefined;
            if (drawing.master && typeof drawing.master === 'object') {
                if ('type' in drawing.master) {
                    stationId = (drawing.master as Unsafe).master;
                }
            }
            if (!stationId) {
                stationId = drawing._station || drawing.id;
            }

            if (!stationId || !stationIds.has(stationId)) continue;

            filteredIndices.push(i);
        }

        // Sort by station order. Within one station, keep the default drawing
        // first and free drawings after it. Array.sort is stable, so equal
        // keys keep source order.
        const stationIndexById = new Map<string, number>();
        fontStations.forEach((m: Station, index: number) => {
            if (!stationIndexById.has(m.id)) stationIndexById.set(m.id, index);
        });
        const sortKeys = new Map<number, { pos: number; rank: number }>();
        for (const i of filteredIndices) {
            const stationData = drawingsData[i].master;
            const isTagged =
                !!stationData &&
                typeof stationData === 'object' &&
                'type' in stationData;
            const sortStationId = isTagged
                ? (stationData as Unsafe).master || ''
                : drawingsData[i].id || '';
            const stationIndex = stationIndexById.get(sortStationId);
            sortKeys.set(i, {
                pos:
                    stationIndex === undefined
                        ? fontStations.length
                        : stationIndex,
                rank:
                    isTagged && stationData.type === 'DefaultForMaster' ? 0 : 1
            });
        }
        filteredIndices.sort((a, b) => {
            const keyA = sortKeys.get(a)!;
            const keyB = sortKeys.get(b)!;
            return keyA.pos - keyB.pos || keyA.rank - keyB.rank;
        });
        const wrappers = filteredIndices.map(
            (i: number) => new Drawing(drawingsData, i, this)
        );
        const readOnly = getReadOnlyCollectionValue(
            wrappers,
            'Glyph.drawings is a read-only collection view. Use addDrawing() or removeDrawing() for structural edits.'
        );
        this._drawingWrappers = wrappers;
        this._drawingWrappersReadOnly = readOnly;
        this._drawingWrappersLayersRef = drawingsData;
        this._drawingWrappersSignature = sig;
        return readOnly;
    }

    get exported(): boolean | undefined {
        return this.data.exported;
    }

    set exported(value: boolean | undefined) {
        this._setDataProp('exported', value);
    }

    get direction(): Babelfont.Direction | undefined {
        return this.data.direction;
    }

    set direction(value: Babelfont.Direction | undefined) {
        this._setDataProp('direction', value);
    }

    /**
     * Add a new drawing to the glyph.
     *
     * Default drawings (`DefaultForMaster`) use the station id as the drawing id so fontc
     * can resolve each source to a station location.
     * @example
     * drawing = glyph.addDrawing(500)  # 500 units wide
     * drawing = glyph.addDrawing(500, {"type": "DefaultForMaster", "master": station.id}, station.id)
     */
    addDrawing(
        width: number,
        station?: Babelfont.LayerType,
        requestedDrawingId?: string | null
    ): Drawing {
        assertModelMutationAllowed();
        assertFiniteDrawingMetric('width', width);
        if (!station) {
            throw new TypeError(
                'A new drawing needs a station: pass the station it belongs to.'
            );
        }
        // A new drawing is made from this window’s own station list, so its
        // station must be in it. Writes of existing drawings are not checked
        // this way: a station add or remove reaches font-core and the glyph
        // documents in separate packets.
        const font = this.parent();
        if (
            font instanceof Font &&
            station.type !== 'FreeFloating' &&
            typeof station.master === 'string' &&
            station.master.length &&
            !font.findStation(station.master)
        ) {
            throw new TypeError(
                `A new drawing can’t belong to station “${station.master}”: the font has no such station.`
            );
        }
        if (!this.data.layers) {
            this.data.layers = [];
        }

        const defaultStationId =
            station?.type === 'DefaultForMaster' &&
            typeof station.master === 'string' &&
            station.master.length
                ? station.master
                : null;
        const drawingData: Babelfont.Layer = {
            width,
            id: this.createUniqueDrawingId(
                requestedDrawingId ?? defaultStationId
            ),
            shapes: []
        };
        drawingData.master = cloneForHistory(station);
        return this.appendRawDrawing(drawingData);
    }

    addBackgroundDrawing(foreground: Drawing): Drawing {
        assertModelMutationAllowed();
        if (foreground.is_background) {
            throw new Error(
                'A background drawing cannot own another background drawing'
            );
        }

        const existing = foreground.background_drawing_id
            ? this.findDrawingById(foreground.background_drawing_id)
            : undefined;
        if (existing?.is_background) {
            return existing;
        }

        // Added whole: a drawing first added as a station drawing and only
        // then marked as a background is, in between, a second drawing at
        // that station, and caches built from that state fail to compile.
        const drawingData: Babelfont.Layer = {
            width: foreground.width,
            id: this.createUniqueDrawingId(),
            shapes: [],
            is_background: true,
            background_layer_id: foreground.id
        };
        const foregroundStation = foreground.station;
        if (!foregroundStation) {
            throw new TypeError(
                `Drawing ${foreground.id} has no station link, so its background drawing cannot have one.`
            );
        }
        drawingData.master = cloneForHistory(foregroundStation);
        if (foreground.location) {
            drawingData.location = cloneForHistory(foreground.location);
        }
        const background = this.appendRawDrawing(drawingData);
        foreground.background_drawing_id = background.id;
        return background;
    }

    /**
     * Remove a drawing at the specified index
     */
    removeDrawing(index: number): void {
        assertModelMutationAllowed();
        if (this.data.layers) {
            if (index < 0 || index >= this.data.layers.length) {
                return;
            }

            assertModelMutationAllowed();

            const [removedDrawing] = this.data.layers.splice(index, 1);
            if (removedDrawing === undefined) {
                return;
            }
            this._drawingWrappers = null; // Invalidate cache
            const drawingKey = removedDrawing.id ?? index;
            try {
                recordRemoveAndMarkDirty(
                    [...this.getPath(), 'layers', drawingKey],
                    removedDrawing,
                    this
                );
            } catch (error) {
                this.data.layers.splice(index, 0, removedDrawing);
                this._drawingWrappers = null;
                throw error;
            }
        }
    }

    /**
     * Replace the stored drawing `id` with the whole record `drawingData`
     * (same id) at the same place, recorded as that drawing removed and the
     * new record added so undo, redo and collaborators get every key it
     * drops. A drawing that isn’t stored throws.
     * @internal
     */
    _replaceDrawingRecord(id: string, drawingData: Babelfont.Layer): Drawing {
        assertModelMutationAllowed();
        const context = `replacing drawing “${id}” of glyph “${this.data.name}”`;
        if (drawingData.id !== id) {
            throw new RestingDrawingWriteError(
                `the new record has id “${String(drawingData.id)}”`,
                context
            );
        }
        assertDrawingIdentityForWrite(drawingData, context);
        const layers = this.data.layers ?? [];
        const index = layers.findIndex(
            (drawing: Babelfont.Layer) => drawing.id === id
        );
        if (index < 0) {
            throw new RestingDrawingWriteError(
                'the drawing is not stored',
                context
            );
        }
        const path = [...this.getPath(), 'layers', id];
        let insertedReplacement = false;
        let removed: Babelfont.Layer | undefined;
        try {
            [removed] = layers.splice(index, 1);
            this._drawingWrappers = null;
            recordRemoveAndMarkDirty(path, removed, this);
            layers.splice(index, 0, drawingData);
            insertedReplacement = true;
            this._drawingWrappers = null;
            recordAddAndMarkDirty(path, drawingData, this);
        } catch (error) {
            if (removed !== undefined) {
                if (insertedReplacement) {
                    layers.splice(index, 1, removed);
                } else {
                    layers.splice(index, 0, removed);
                }
            }
            this._drawingWrappers = null;
            throw error;
        }
        return new Drawing(layers, index, this);
    }

    /**
     * Remove a drawing by its backing-array ID.
     */
    removeDrawingById(id: string): void {
        assertModelMutationAllowed();
        if (!this.data.layers) {
            return;
        }

        const index = this.data.layers.findIndex((drawing: Unsafe) => {
            return drawing.id === id;
        });

        if (index >= 0) {
            this.removeDrawing(index);
        }
    }

    /**
     * Find a drawing by ID
     */
    findDrawingById(id: string): Drawing | undefined {
        const index = this.data.layers.findIndex((l: Unsafe) => l.id === id);
        return index >= 0
            ? new Drawing(this.data.layers, index, this)
            : undefined;
    }

    /**
     * Rewrite metrics keys and component refs on every stored drawing, including
     * backgrounds filtered out of the public `drawings` view.
     */
    /**
     * Component bases and metrics-key names on every stored drawing,
     * including backgrounds. The rename dialog plans rewires from this.
     */
    _collectRenameReferences(): {
        references: string[];
        components: string[];
    } {
        const font = this.parent() as Font | null;
        const references: string[] = [];
        const components: string[] = [];
        if (!font) {
            return { references, components };
        }
        const pushReference = (name: string | null | undefined): void => {
            if (!name || references.includes(name)) {
                return;
            }
            references.push(name);
        };
        const pushMetrics = (raw: string | undefined): void => {
            if (!raw) {
                return;
            }
            const parsed = parseMetricsKey(font, raw);
            if (
                'error' in parsed ||
                parsed.kind !== 'reference' ||
                !parsed.glyphName
            ) {
                return;
            }
            pushReference(parsed.glyphName);
        };
        pushMetrics(this.leftMetricsKey);
        pushMetrics(this.rightMetricsKey);
        const drawings = this.data.layers;
        if (!Array.isArray(drawings)) {
            return { references, components };
        }
        for (let index = 0; index < drawings.length; index++) {
            const drawing = new Drawing(drawings, index, this);
            pushMetrics(drawing.leftMetricsKey);
            pushMetrics(drawing.rightMetricsKey);
            for (const component of drawing.components) {
                const reference = component.reference;
                if (!reference) {
                    continue;
                }
                if (!components.includes(reference)) {
                    components.push(reference);
                }
                pushReference(reference);
            }
        }
        return { references, components };
    }

    _rewriteStoredDrawingNameReferences(
        replaceName: (value: string) => string,
        replaceMetricsKey: (value: string | undefined) => string | undefined
    ): void {
        if (!Array.isArray(this.data.layers)) {
            return;
        }
        for (let index = 0; index < this.data.layers.length; index++) {
            const drawing = new Drawing(this.data.layers, index, this);
            const currentLeftKey = drawing.leftMetricsKey;
            const leftDrawingKey = replaceMetricsKey(currentLeftKey);
            if (leftDrawingKey !== currentLeftKey) {
                drawing.leftMetricsKey = leftDrawingKey;
            }
            const currentRightKey = drawing.rightMetricsKey;
            const rightDrawingKey = replaceMetricsKey(currentRightKey);
            if (rightDrawingKey !== currentRightKey) {
                drawing.rightMetricsKey = rightDrawingKey;
            }
            for (const component of drawing.components) {
                const currentReference = component.reference;
                const reference = replaceName(currentReference);
                if (reference !== currentReference) {
                    component.reference = reference;
                }
            }
        }
    }

    /**
     * Remove component instances whose reference is in `deletedNames`.
     * Walks every stored drawing, including backgrounds.
     */
    _removeStoredDrawingComponentReferences(
        deletedNames: ReadonlySet<string>
    ): void {
        if (!Array.isArray(this.data.layers) || deletedNames.size === 0) {
            return;
        }
        for (let index = 0; index < this.data.layers.length; index++) {
            const drawing = new Drawing(this.data.layers, index, this);
            // Remove by descending index so later removals do not invalidate
            // earlier indices, and never retain Component wrappers across splices.
            for (
                let shapeIndex = (drawing.shapes?.length ?? 0) - 1;
                shapeIndex >= 0;
                shapeIndex--
            ) {
                const shapes = drawing.shapes;
                if (!shapes || shapeIndex >= shapes.length) {
                    continue;
                }
                const shape = shapes[shapeIndex];
                const rawShape = shape
                    ? ((shape as Unsafe).data as Unsafe | undefined)
                    : undefined;
                if (!rawShape || typeof rawShape !== 'object') {
                    continue;
                }
                const reference =
                    rawShape.reference ?? rawShape.Component?.reference;
                if (
                    typeof reference === 'string' &&
                    deletedNames.has(reference)
                ) {
                    drawing.removeShape(shapeIndex);
                }
            }
        }
    }

    /**
     * Clear metrics keys on stored drawings that reference deleted glyphs.
     */
    _clearStoredDrawingMetricsKeysReferencing(
        deletedNames: ReadonlySet<string>,
        font: Font
    ): void {
        if (!Array.isArray(this.data.layers) || deletedNames.size === 0) {
            return;
        }
        for (let index = 0; index < this.data.layers.length; index++) {
            const drawing = new Drawing(this.data.layers, index, this);
            if (
                metricsKeyReferencesAnyGlyph(
                    font,
                    drawing.leftMetricsKey,
                    deletedNames
                )
            ) {
                drawing.leftMetricsKey = undefined;
            }
            if (
                metricsKeyReferencesAnyGlyph(
                    font,
                    drawing.rightMetricsKey,
                    deletedNames
                )
            ) {
                drawing.rightMetricsKey = undefined;
            }
        }
    }

    /**
     * Find a drawing by station ID
     */
    findDrawingByStationId(stationId: string): Drawing | undefined {
        const index = this.data.layers.findIndex((l: Unsafe) => {
            const station = l.master;
            if (!station) return false;
            if (typeof station === 'object') {
                if (
                    station.type === 'DefaultForMaster' &&
                    station.master === stationId
                ) {
                    return true;
                }
                if (
                    station.type === 'AssociatedWithMaster' &&
                    station.master === stationId
                ) {
                    return true;
                }
            }
            return false;
        });
        return index >= 0
            ? new Drawing(this.data.layers, index, this)
            : undefined;
    }

    /**
     * Returns True/False based on whether the outline structure (components + paths + anchors) is compatible across all main drawings of this glyph.
     */
    get isCompatible(): boolean {
        return this.calculateOutlineCompatibility().compatible;
    }

    /**
     * Compare outline structure across main drawings (the same list shown in the UI).
     *
     * Source fingerprints include path `fip001-boolean` flags. When any path in
     * this glyph or its component tree is a subtraction cutter, compatibility
     * also ANDs post-boolean (Linesweeper) fingerprints from the compile worker.
     */
    calculateOutlineCompatibility(): {
        compatible: boolean;
        drawingCount: number;
        referenceDrawingId?: string;
        incompatibleDrawingIds: string[];
    } {
        const font = this.parent() as { _docHandle?: number } | null;
        const rustCompat =
            font?._docHandle && font._docHandle > 0 && this.name
                ? runRustOutlineCompatibility(font._docHandle, this.name)
                : null;
        let drawingCount: number;
        let referenceDrawingId: string | undefined;
        let incompatibleDrawingIds: string[];
        if (rustCompat) {
            drawingCount = rustCompat.drawingCount;
            referenceDrawingId = rustCompat.referenceDrawingId;
            incompatibleDrawingIds = [...rustCompat.incompatibleDrawingIds];
        } else {
            const drawings = this.drawings || [];
            if (drawings.length === 0) {
                return {
                    compatible: true,
                    drawingCount: 0,
                    incompatibleDrawingIds: []
                };
            }
            if (drawings.length === 1) {
                return {
                    compatible: true,
                    drawingCount: 1,
                    referenceDrawingId: this.getDrawingIdentifier(drawings[0]),
                    incompatibleDrawingIds: []
                };
            }
            drawingCount = drawings.length;
            referenceDrawingId = this.getDrawingIdentifier(drawings[0]);
            const referenceFingerprint = drawings[0].fingerprint;
            incompatibleDrawingIds = [];
            for (let i = 1; i < drawings.length; i++) {
                const drawing = drawings[i];
                if (drawing.fingerprint !== referenceFingerprint) {
                    incompatibleDrawingIds.push(
                        this.getDrawingIdentifier(drawing)
                    );
                }
            }
        }

        if (
            drawingCount > 1 &&
            referenceDrawingId &&
            glyphTreeHasSubtraction(this)
        ) {
            const drawings = this.drawings || [];
            const sourceKey = glyphBooleanSourceKey(this);
            const cached = filteredBooleanFingerprintCache.get(this.name);
            if (!cached || cached.sourceKey !== sourceKey) {
                this.scheduleFilteredBooleanFingerprintRefresh(sourceKey);
            } else {
                const referenceFiltered = cached.layers[referenceDrawingId];
                for (let i = 1; i < drawings.length; i++) {
                    const drawing = drawings[i];
                    const drawingId = this.getDrawingIdentifier(drawing);
                    if (cached.layers[drawingId] !== referenceFiltered) {
                        if (!incompatibleDrawingIds.includes(drawingId)) {
                            incompatibleDrawingIds.push(drawingId);
                        }
                    }
                }
            }
        }

        return {
            compatible: incompatibleDrawingIds.length === 0,
            drawingCount,
            referenceDrawingId,
            incompatibleDrawingIds
        };
    }

    private scheduleFilteredBooleanFingerprintRefresh(sourceKey: string): void {
        if (typeof window === 'undefined') {
            return;
        }
        if (window.glyphCanvas?.outlineEditor?.draggingSomething) {
            return;
        }
        const glyphName = this.name;
        if (!glyphName) {
            return;
        }
        if (filteredBooleanFingerprintInflight.get(glyphName) === sourceKey) {
            return;
        }
        const fontCompilation = window.fontCompilation as
            | {
                  requestFilteredBooleanFingerprints?: (
                      name: string
                  ) => Promise<Record<string, string>>;
              }
            | undefined;
        if (
            typeof fontCompilation?.requestFilteredBooleanFingerprints !==
            'function'
        ) {
            return;
        }
        filteredBooleanFingerprintInflight.set(glyphName, sourceKey);
        void fontCompilation
            .requestFilteredBooleanFingerprints(glyphName)
            .then((drawings) => {
                if (
                    filteredBooleanFingerprintInflight.get(glyphName) !==
                    sourceKey
                ) {
                    return;
                }
                filteredBooleanFingerprintInflight.delete(glyphName);
                filteredBooleanFingerprintCache.set(glyphName, {
                    sourceKey,
                    layers: drawings || {}
                });
                const font = window.currentFontModel;
                const dependents =
                    font &&
                    typeof font.collectComponentDependentGlyphs === 'function'
                        ? font.collectComponentDependentGlyphs([glyphName], {
                              includeSourceGlyphNames: true
                          })
                        : new Set([glyphName]);
                // Post-boolean VF fingerprints arrived; refresh compatibility UI.
                window.dispatchEvent(
                    new CustomEvent('filteredBooleanCompatibilityUpdated', {
                        detail: {
                            glyphNames: [...dependents]
                        }
                    })
                );
                const glyph =
                    typeof font?.findGlyph === 'function'
                        ? font.findGlyph(glyphName)
                        : this;
                for (const drawing of glyph?.drawings || []) {
                    if (!drawing?.id) {
                        continue;
                    }
                    window.dispatchEvent(
                        new CustomEvent('drawingFingerprintChanged', {
                            detail: {
                                glyphName,
                                layerId: drawing.id
                            }
                        })
                    );
                }
            })
            .catch(() => {
                if (
                    filteredBooleanFingerprintInflight.get(glyphName) ===
                    sourceKey
                ) {
                    filteredBooleanFingerprintInflight.delete(glyphName);
                }
            });
    }

    get [Symbol.toStringTag](): string {
        return 'Glyph';
    }

    toString(): string {
        const codepoints =
            this.codepoints
                ?.map(
                    (cp) =>
                        `U+${cp.toString(16).toUpperCase().padStart(4, '0')}`
                )
                .join(', ') || 'none';
        const drawingCount = this.drawings?.length || 0;
        return `<Glyph "${this.name}" [${codepoints}] ${drawingCount} drawings>`;
    }
}

/**
 * An authorable view over one conditional Glyphs feature-variation drawing family.
 */
export class FeatureVariationGlyph {
    constructor(
        readonly sourceGlyph: Glyph,
        readonly id: string
    ) {}

    get name(): string {
        return this.sourceGlyph.name;
    }

    /**
     * Shared Glyphs feature-variation conditions. Each item is `{ min?, max? }`
     * for the corresponding font axis (same order as `font.axes`).
     * @example
     * feature_variation.axisRules[0].min
     */
    get axisRules(): FeatureVariationAxisRule[] {
        const drawing = this.drawings[0];
        const attributes = drawing?.format_specific?.[
            GLYPHS_FEATURE_VARIATION_ATTRIBUTES_KEY
        ] as Record<string, Unsafe> | undefined;
        return Array.isArray(attributes?.axisRules)
            ? (cloneForHistory(
                  attributes.axisRules
              ) as FeatureVariationAxisRule[])
            : [];
    }

    /**
     * Replace the shared Glyphs feature-variation rules on every raw family drawing.
     */
    setAxisRules(axisRules: FeatureVariationAxisRule[]): FeatureVariationGlyph {
        const nextFamilyId = canonicalAxisRulesKey(axisRules);
        if (!nextFamilyId) {
            throw new Error('Variation axisRules must be an array.');
        }
        if (
            nextFamilyId !== this.id &&
            this.sourceGlyph.getFeatureVariationDrawingEntries(nextFamilyId)
                .length > 0
        ) {
            throw new Error(
                'A variation with these axis rules already exists.'
            );
        }

        const drawings = [...this.drawings];
        if (drawings.length === 0) {
            throw new Error('Variation has no associated drawings.');
        }

        return withBridgeTransaction(
            'Update variation settings',
            'feature-code',
            'feature',
            () => {
                for (const drawing of drawings) {
                    const attributes =
                        drawing.format_specific?.[
                            GLYPHS_FEATURE_VARIATION_ATTRIBUTES_KEY
                        ];
                    drawing.format_specific = {
                        ...(drawing.format_specific || {}),
                        [GLYPHS_FEATURE_VARIATION_ATTRIBUTES_KEY]: {
                            ...(attributes &&
                            typeof attributes === 'object' &&
                            !Array.isArray(attributes)
                                ? cloneForHistory(attributes)
                                : {}),
                            axisRules: cloneForHistory(axisRules)
                        }
                    };
                }

                return new FeatureVariationGlyph(
                    this.sourceGlyph,
                    nextFamilyId
                );
            },
            this.sourceGlyph
        );
    }

    get drawings(): Drawing[] {
        return getReadOnlyCollectionValue(
            this.sourceGlyph
                .getFeatureVariationDrawingEntries(this.id)
                .map((entry) => entry.drawing),
            'FeatureVariationGlyph.drawings is a read-only collection view. Use addDrawing() or removeDrawing() for structural edits.'
        );
    }

    findDrawingById(id: string): Drawing | undefined {
        return this.drawings.find((drawing) => drawing.id === id);
    }

    findDrawingByStationId(stationId: string): Drawing | undefined {
        return this.drawings.find((drawing) => {
            const station = drawing.station as Unsafe;
            return station?.master === stationId;
        });
    }

    addDrawing(
        width: number,
        station?: Babelfont.LayerType,
        requestedDrawingId?: string | null
    ): Drawing {
        assertModelMutationAllowed();
        if (!station || station.type !== 'AssociatedWithMaster') {
            throw new Error(
                'Variation drawings must be associated with a station.'
            );
        }
        const drawing = this.sourceGlyph.addDrawing(
            width,
            station,
            requestedDrawingId
        );
        drawing.format_specific = {
            ...(drawing.format_specific || {}),
            [GLYPHS_FEATURE_VARIATION_ATTRIBUTES_KEY]: {
                axisRules: this.axisRules
            }
        };
        return drawing;
    }

    removeDrawing(index: number): void {
        assertModelMutationAllowed();
        const drawing = this.drawings[index];
        if (drawing?.id) {
            this.sourceGlyph.removeDrawingById(drawing.id);
        }
    }

    removeDrawingById(id: string): void {
        assertModelMutationAllowed();
        const drawing = this.findDrawingById(id);
        if (drawing) {
            this.sourceGlyph.removeDrawingById(id);
        }
    }

    get [Symbol.toStringTag](): string {
        return 'FeatureVariationGlyph';
    }

    toString(): string {
        return `<FeatureVariationGlyph "${this.name}" ${this.drawings.length} drawings>`;
    }
}

/**
 * Variation axis in a variable font
 */
export class Axis extends ArrayElementBase {
    getPathSegment(): (string | number)[] {
        return ['axes', this._index];
    }

    /**
     * Localized axis name. Access language tags as attributes
     * (`axis.name.dflt`). Do not use `.get()`.
     */
    get name(): Babelfont.I18NDictionary {
        return this._getLiveProp('name');
    }

    set name(value: Babelfont.I18NDictionary) {
        this._setDataProp('name', value);
    }

    get tag(): string {
        return this.data.tag;
    }

    set tag(value: string) {
        this._setDataProp('tag', value);
    }

    get id(): string {
        return this.data.id;
    }

    set id(value: string) {
        this._setDataProp('id', value);
    }

    get min(): number | undefined {
        return this.data.min;
    }

    set min(value: number | undefined) {
        this._setDataProp('min', value);
    }

    get max(): number | undefined {
        return this.data.max;
    }

    set max(value: number | undefined) {
        this._setDataProp('max', value);
    }

    get default(): number | undefined {
        return this.data.default;
    }

    set default(value: number | undefined) {
        this._setDataProp('default', value);
    }

    /**
     * avar mapping: list of `[userspace, designspace]` coordinate pairs.
     */
    get map(): [number, number][] | undefined {
        return this._getLiveProp('map');
    }

    set map(value: [number, number][] | undefined) {
        this._setDataProp('map', value);
    }

    get hidden(): boolean | undefined {
        return this.data.hidden;
    }

    set hidden(value: boolean | undefined) {
        this._setDataProp('hidden', value);
    }

    get values(): number[] | undefined {
        return this._getLiveProp('values');
    }

    set values(value: number[] | undefined) {
        this._setDataProp('values', value);
    }

    get [Symbol.toStringTag](): string {
        return 'Axis';
    }

    toString(): string {
        const range = `${this.min ?? '?'}-${this.default ?? '?'}-${this.max ?? '?'}`;
        return `<Axis "${formatReprName(this.name)}" tag="${this.tag}" ${range}>`;
    }
}

/**
 * A station: a font-wide named location in the designspace that carries metrics, kerning and guides
 */
export class Station extends ArrayElementBase {
    private _guideWrappers: Guide[] | null = null;

    getPathSegment(): (string | number)[] {
        return ['masters', this._index];
    }

    /**
     * Localized station name. Access language tags as attributes
     * (`station.name.dflt`). Do not use `.get()`.
     */
    get name(): Babelfont.I18NDictionary {
        return this._getLiveProp('name');
    }

    set name(value: Babelfont.I18NDictionary) {
        this._setDataProp('name', value);
    }

    get id(): string {
        return this.data.id;
    }

    set id(value: string) {
        this._setDataProp('id', value);
    }

    /**
     * Station location in designspace. Access axis tags as attributes
     * (`station.location.wght`).
     * @example
     * print(station.location)
     * print(station.location.wght)
     */
    get location(): DesignspaceLocation | undefined {
        return this._getLiveProp('location');
    }

    set location(value: DesignspaceLocation | undefined) {
        this._setDataProp('location', value);
    }

    get guides(): Guide[] | undefined {
        return getGuidesForOwner(
            this,
            this.data.guides,
            this._guideWrappers,
            (wrappers) => {
                this._guideWrappers = wrappers;
            },
            'Station.guides is a read-only collection view. Use addGuide() or removeGuide() for structural edits.'
        );
    }

    addGuide(
        pos: Babelfont.Position,
        name?: string,
        color?: Babelfont.Color
    ): Guide {
        return addGuideToOwner(
            this,
            this.data,
            () => {
                this._guideWrappers = null;
            },
            pos,
            name,
            color
        );
    }

    removeGuide(index: number): void {
        removeGuideFromOwner(
            this,
            this.data,
            () => {
                this._guideWrappers = null;
            },
            index
        );
    }

    /**
     * Per-station vertical metrics. Access as attributes: `XHeight`, `CapHeight`,
     * `Ascender`, `Descender`, `ItalicAngle`, `HheaAscender`, `HheaDescender`,
     * `HheaLineGap`, `WinAscent`, `WinDescent`, `TypoAscender`, `TypoDescender`,
     * `TypoLineGap`, `SubscriptXSize`, `SubscriptYSize`, `SubscriptXOffset`,
     * `SubscriptYOffset`, `SuperscriptXSize`, `SuperscriptYSize`,
     * `SuperscriptXOffset`, `SuperscriptYOffset`, `StrikeoutSize`,
     * `StrikeoutPosition`, `UnderlinePosition`, `UnderlineThickness`,
     * `HheaCaretSlopeRise`, `HheaCaretSlopeRun`, `HheaCaretOffset`.
     * @example
     * xh = station.metrics.XHeight
     * station.metrics.Ascender = 800
     */
    get metrics(): StationMetrics {
        return this._getLiveProp('metrics');
    }

    set metrics(value: StationMetrics) {
        this._setDataProp('metrics', value);
    }

    /**
     * LTR kerning: pair key `"left:right"` → value. Keys are glyph names or
     * `@groupName` (first vs second group from key position).
     * @example
     * station.kerning["A:V"] = -80
     */
    get kerning(): Record<string, number> {
        const live = this._getLiveProp('kerning') as Record<string, number>;
        if (!live || typeof live !== 'object') {
            return live;
        }
        const station = this;
        const triggerPairRecompose = (prop: string | symbol): void => {
            if (typeof prop !== 'string') return;
            const sep = prop.indexOf(':');
            if (sep <= 0 || sep >= prop.length - 1) return;
            const host = station.parent() as
                | {
                      rebuildAutomaticCompositesForKerningPair?: (
                          firstKey: string,
                          secondKey: string
                      ) => Set<string>;
                  }
                | null
                | undefined;
            host?.rebuildAutomaticCompositesForKerningPair?.(
                prop.slice(0, sep),
                prop.slice(sep + 1)
            );
        };
        return new Proxy(live, {
            set(target, prop, value, receiver) {
                const ok = Reflect.set(target, prop, value, receiver);
                if (ok) triggerPairRecompose(prop);
                return ok;
            },
            deleteProperty(target, prop) {
                const ok = Reflect.deleteProperty(target, prop);
                if (ok) triggerPairRecompose(prop);
                return ok;
            }
        });
    }

    set kerning(value: Record<string, number>) {
        assertModelMutationAllowed();
        const oldFlat = flattenKerningMap(this.data.kerning);
        const nextFlat = flattenKerningMap(value);
        this._setDataProp('kerning', nextFlat as Unsafe);
        if (suppressModelRecordingDepth === 0) {
            const host = this.parent() as
                | {
                      rebuildAutomaticCompositesForKerningPair?: (
                          firstKey: string,
                          secondKey: string
                      ) => Set<string>;
                  }
                | null
                | undefined;
            if (host?.rebuildAutomaticCompositesForKerningPair) {
                const notifyChangedPair = (key: string): void => {
                    const sep = key.indexOf(':');
                    if (sep <= 0 || sep >= key.length - 1) {
                        return;
                    }
                    host.rebuildAutomaticCompositesForKerningPair?.(
                        key.slice(0, sep),
                        key.slice(sep + 1)
                    );
                };
                for (const key of Object.keys(nextFlat)) {
                    if (oldFlat[key] !== nextFlat[key]) {
                        notifyChangedPair(key);
                    }
                }
                for (const key of Object.keys(oldFlat)) {
                    if (!(key in nextFlat)) {
                        notifyChangedPair(key);
                    }
                }
            }
        }
    }

    /**
     * RTL kerning: pair key `"first:second"` → value, same operand rules
     * as LTR.
     * @example
     * station.kerning_rtl["reh-ar:alef-ar"] = -80
     */
    get kerning_rtl(): Record<string, number> {
        return this._getLiveProp('kerning_rtl');
    }

    set kerning_rtl(value: Record<string, number>) {
        this._setDataProp('kerning_rtl', flattenKerningMap(value));
    }

    /**
     * Per-station OpenType table overrides as a live dict (not a list).
     * Same keys as `Font.custom_ot_values`. Station-varying vertical metrics
     * belong on `metrics`, not here.
     */
    get custom_ot_values(): Babelfont.CustomOTValues | undefined {
        return this._getLiveProp('custom_ot_values');
    }

    set custom_ot_values(value: Babelfont.CustomOTValues | undefined) {
        this._setDataProp('custom_ot_values', value);
    }

    async reinterpolateDrawings(): Promise<void> {
        assertModelMutationAllowed();
        const windowFontAtStart = getCurrentWindowFontModel();
        const bridgeAtStart = getWorkerUpdateBridge();
        bridgeAtStart?.assertLocalWriteAllowed?.(
            'edit “Reinterpolate station drawings”'
        );

        const isStaleContext = (
            expectedBridge: WorkerGeneratedUpdateBridge | null
        ): boolean =>
            getCurrentWindowFontModel() !== windowFontAtStart ||
            getWorkerUpdateBridge() !== expectedBridge;

        if (typeof window !== 'undefined') {
            await (window as Unsafe).fontManager?.hydrateAllLocalGlyphs?.();
        }
        if (isStaleContext(bridgeAtStart)) {
            return;
        }
        assertModelMutationAllowed();
        bridgeAtStart?.assertLocalWriteAllowed?.(
            'edit “Reinterpolate station drawings”'
        );

        const parentFont = this.parent();
        assertStationTopologyChangeAllowed(
            parentFont instanceof Font ? parentFont : null
        );
        const outlineEditor =
            typeof window !== 'undefined'
                ? (window as Unsafe).glyphCanvas?.outlineEditor
                : null;
        if (
            outlineEditor &&
            typeof outlineEditor.reinterpolateAllDrawingsForStation ===
                'function'
        ) {
            await outlineEditor.reinterpolateAllDrawingsForStation(this.id);
            return;
        }

        const bridge = getWorkerUpdateBridge();
        if (!bridge?.applyLocalGeneratedYjsUpdate) {
            return;
        }
        bridge.assertLocalWriteAllowed?.(
            'edit “Reinterpolate station drawings”'
        );

        beginLoadingCursor();
        beginStartupInteractionLock();
        try {
            const batchResult = await awaitStationWorkerBatch(
                'reinterpolate the station’s drawings',
                window.fontManager.buildWorkerReinterpolateStationDrawingsBatch(
                    this.id
                )
            );
            if (isStaleContext(bridge)) {
                return;
            }
            assertModelMutationAllowed();
            bridge.assertLocalWriteAllowed?.(
                'edit “Reinterpolate station drawings”'
            );
            if (!workerBatchHasEdits(batchResult)) {
                return;
            }

            applyWorkerGeneratedYjsUpdate(
                bridge,
                batchResult.update,
                buildInterpolationRustBatchOperations(batchResult.metadata),
                'Reinterpolate drawing batch sync',
                batchResult.updates?.length ? batchResult.updates : undefined
            );
        } finally {
            endStartupInteractionLock();
            endLoadingCursor();
        }
    }

    async delete(): Promise<boolean> {
        const font = this.parent();
        if (!(font instanceof Font)) {
            return false;
        }

        return font.removeStationsByIds([this.id]);
    }

    get [Symbol.toStringTag](): string {
        return 'Station';
    }

    toString(): string {
        const location = formatReprLocation(this.location);
        return `<Station "${formatReprName(this.name)}" id="${this.id}"${location ? ` ${location}` : ''}>`;
    }
}

/**
 * Named instance in a variable font
 */
export class Instance extends ArrayElementBase {
    getPathSegment(): (string | number)[] {
        return ['instances', this._index];
    }

    get id(): string {
        return this.data.id;
    }

    set id(value: string) {
        this._setDataProp('id', value);
    }

    /**
     * Localized instance name. Access language tags as attributes
     * (`instance.name.dflt`). Do not use `.get()`.
     */
    get name(): Babelfont.I18NDictionary {
        return this._getLiveProp('name');
    }

    set name(value: Babelfont.I18NDictionary) {
        this._setDataProp('name', value);
    }

    /**
     * Instance location in designspace. Access axis tags as attributes
     * (`instance.location.wght`).
     */
    get location(): DesignspaceLocation | undefined {
        return this._getLiveProp('location');
    }

    set location(value: DesignspaceLocation | undefined) {
        this._setDataProp('location', value);
    }

    /**
     * Same OpenType name-table fields as `Font.names`. Access language tags as
     * attributes (`instance.custom_names.family_name.dflt`). Do not use
     * `.get()`.
     */
    get custom_names(): Babelfont.Names {
        return this._getLiveProp('custom_names');
    }

    set custom_names(value: Babelfont.Names) {
        this._setDataProp('custom_names', value);
    }

    get variable(): boolean | undefined {
        return this.data.variable;
    }

    set variable(value: boolean | undefined) {
        this._setDataProp('variable', value);
    }

    get linked_style(): string | undefined {
        return this.data.linked_style;
    }

    set linked_style(value: string | undefined) {
        this._setDataProp('linked_style', value);
    }

    get [Symbol.toStringTag](): string {
        return 'Instance';
    }

    toString(): string {
        const location = formatReprLocation(this.location);
        return `<Instance "${formatReprName(this.name)}"${location ? ` ${location}` : ''}>`;
    }
}

/** Key under which Glyphs.app stores RTL kerning in Font.format_specific. */
/**
 * Where Glyphs files keep RTL kerning, font-wide. Fonts read by the current
 * babelfont have it on each station's flat `kerning_rtl` instead; the key is
 * only left for station ids the font has no station of.
 */
const KEY_KERNING_RTL = 'com.schriftgestalt.Glyphs.kerningRTL';

function remapFlatKerningPairKeys(
    kerning: Record<string, number>,
    replaceName: (name: string) => string
): Record<string, number> {
    const next: Record<string, number> = {};
    for (const [pair, value] of Object.entries(kerning)) {
        const separator = pair.indexOf(':');
        if (separator < 0) {
            next[replaceName(pair)] = value;
            continue;
        }
        const left = pair.slice(0, separator);
        const right = pair.slice(separator + 1);
        next[`${replaceName(left)}:${replaceName(right)}`] = value;
    }
    return next;
}

/**
 * The main font class representing a complete font
 */
export function normalizeLegacyGlyphsRtlKerning(
    data: Babelfont.Font
): Babelfont.Font {
    const stations = Array.isArray(data.masters) ? data.masters : [];

    // Pair-key maps (`"left:right"`). Nested `{left: {right: n}}` is flattened.
    for (const station of stations) {
        station.kerning = flattenKerningMap(station.kerning) as Unsafe;
        station.kerning_rtl = flattenKerningMap(station.kerning_rtl);
    }

    // Fonts saved before stations had `kerning_rtl` (and the editor's own
    // older saves, which kept both) still carry the Glyphs-style copy. Move
    // what a station lacks onto it, and drop the copy for every station the
    // font has: the flat map is the only truth from now on. Kerning for a
    // station id the font does not have stays, so nothing is lost.
    const formatSpecific = data.format_specific as
        Record<string, unknown> | undefined;
    const rawRtl = formatSpecific?.[KEY_KERNING_RTL] as
        Record<string, Record<string, Record<string, number>>> | undefined;
    if (!formatSpecific || !rawRtl || typeof rawRtl !== 'object') {
        return data;
    }
    const leftover: Record<string, Record<string, Record<string, number>>> = {
        ...rawRtl
    };
    for (const station of stations) {
        const stationId = station.id || '';
        const stationRawRtl = rawRtl[stationId];
        if (!stationRawRtl) {
            continue;
        }
        delete leftover[stationId];
        const kerningRtl = (station.kerning_rtl ||= {});
        for (const [kern1, subtable] of Object.entries(stationRawRtl)) {
            const firstKey = kern1.startsWith('@MMK_R_')
                ? '@' + kern1.slice(7)
                : kern1;
            for (const [kern2, value] of Object.entries(subtable || {})) {
                const secondKey = kern2.startsWith('@MMK_L_')
                    ? '@' + kern2.slice(7)
                    : kern2;
                const pair = `${firstKey}:${secondKey}`;
                if (typeof value === 'number' && !(pair in kerningRtl)) {
                    kerningRtl[pair] = value;
                }
            }
        }
    }
    if (Object.keys(leftover).length) {
        formatSpecific[KEY_KERNING_RTL] = leftover;
    } else {
        delete formatSpecific[KEY_KERNING_RTL];
        if (Object.keys(formatSpecific).length === 0) {
            // An empty map is not stored either; keep the two alike.
            delete (data as { format_specific?: unknown }).format_specific;
        }
    }
    return data;
}

/** Simultaneous old-name to new-name mapping for Font.renameGlyphs. */
export type GlyphRenameMap = ReadonlyMap<string, string>;

/**
 * Optional rewires supplied by the Rename Glyph(s) dialog.
 * Outer key: glyph being renamed. Inner key: component or metrics-key
 * glyph name. Inner value: the reference to write.
 */
export type GlyphRenameOptions = {
    referenceRewires?: ReadonlyMap<string, GlyphRenameMap>;
};

const FONT_PLUGIN_SETTINGS_KEY = 'com.counterpunch.plugin-settings';
const AUTOMATIC_FEATURES_KEY = 'com.counterpunch.automatic-features';
const GENERATOR_STAMP_KEY = 'com.counterpunch.generator';

function pluginValuesBag(
    owner: { format_specific?: Record<string, Unsafe> | undefined },
    pluginId: string
): Record<string, unknown> {
    if (!owner.format_specific || typeof owner.format_specific !== 'object') {
        owner.format_specific = {
            [FONT_PLUGIN_SETTINGS_KEY]: { [pluginId]: { values: {} } }
        };
    }
    const root = owner.format_specific;
    if (
        !root[FONT_PLUGIN_SETTINGS_KEY] ||
        typeof root[FONT_PLUGIN_SETTINGS_KEY] !== 'object'
    ) {
        root[FONT_PLUGIN_SETTINGS_KEY] = {};
    }
    const all = root[FONT_PLUGIN_SETTINGS_KEY] as Record<string, Unsafe>;
    if (!all[pluginId] || typeof all[pluginId] !== 'object') {
        all[pluginId] = { values: {} };
    }
    const entry = all[pluginId] as Record<string, Unsafe>;
    if (!entry.values || typeof entry.values !== 'object') {
        entry.values = {};
    }
    return (
        (
            (owner.format_specific as Record<string, Unsafe>)[
                FONT_PLUGIN_SETTINGS_KEY
            ] as Record<string, Unsafe>
        )[pluginId] as { values: Record<string, unknown> }
    ).values;
}

function readPluginSettingValue(
    owner: ModelBase,
    pluginId: string,
    settingId: string
): unknown {
    return pluginSettingsBag(owner.format_specific)?.[pluginId]?.values?.[
        settingId
    ];
}

function writePluginSettingInTransaction(
    owner: Font | Drawing,
    pluginId: string,
    settingId: string,
    value: unknown
): void {
    withBridgeTransaction(
        'Change plugin setting',
        'model-edit',
        null,
        () => {
            writePluginSettingValue(owner, pluginId, settingId, value);
        },
        owner
    );
}

export function writePluginSettingValue(
    owner: { format_specific?: Record<string, Unsafe> | undefined },
    pluginId: string,
    settingId: string,
    value: unknown
): void {
    const values = pluginValuesBag(owner, pluginId);
    if (value === undefined || value === null) {
        delete values[settingId];
        return;
    }
    values[settingId] = value;
}

type GlyphCodepointIndexEntry = {
    source: Unsafe[];
    index: Map<number, number>;
    duplicates: Set<number> | null;
    rev?: number;
};

/**
 * Self-verifying lazy codepoint → first glyph index cache per `Font`.
 * Kept module-private so `Glyph.codepoints` can invalidate it without
 * exposing new methods on `Font`.
 */
const glyphCodepointIndexCache = new WeakMap<Font, GlyphCodepointIndexEntry>();

export class Font extends ModelBase {
    private _glyphWrappers: Glyph[] | null = null;
    private _glyphsReadOnlySource: Glyph[] | null = null;
    private _glyphsReadOnly: Glyph[] | null = null;
    private _axisWrappers: Axis[] | null = null;
    private _stationWrappers: Station[] | null = null;
    private _stationsReadOnlySource: Station[] | null = null;
    private _stationsReadOnly: Station[] | null = null;
    private _instanceWrappers: Instance[] | null = null;
    private _isRecomputingMetricsKeys = false;
    /** Reverse index: componentGlyphName → Set of glyph names that use it */
    private _reverseComponentIndex: Map<string, Set<string>> | null = null;
    /** Forward index: ownerGlyphName → Set of componentGlyphNames it uses */
    private _forwardComponentIndex: Map<string, Set<string>> | null = null;
    /**
     * Cached metrics-key dependency graph. Rebuilding it walks every
     * glyph × drawing × side and parses each key, which is O(font) — and
     * `recomputeMetricsKeys` needs it on every call, i.e. once per pointer tick
     * during a live drag. Invalidated alongside `_reverseComponentIndex`.
     */
    private _metricsKeyDependencyEntries: MetricsKeyDependencyEntry[] | null =
        null;
    private _metricsKeyDependencyLookup: MetricsKeyDependencyLookup | null =
        null;
    private _topologyVersion: number = 0;

    get topologyVersion(): number {
        return this._topologyVersion;
    }
    /**
     * Cache of glyph names sorted by length descending. Used as a longest-prefix
     * lookup table by metrics-key parsing (`getGlyphNamePrefixMatch`). Invalidated
     * alongside `_reverseComponentIndex` whenever glyphs are added/removed/renamed.
     */
    private _glyphNamesByLengthDesc: string[] | null = null;
    private _glyphNameSet: Set<string> | null = null;

    private _docHandle: number;
    private _docToken: object | null = null;
    private _glyphWrappersHandle: number | null = null;

    constructor(data: Babelfont.Font | number) {
        super(null);
        if (typeof data === 'number') {
            this._docHandle = data;
        } else {
            const existingHandle = getRustDocHandle(data);
            if (existingHandle !== null) {
                this._docHandle = existingHandle;
            } else {
                this._docHandle = openRustDoc(
                    normalizeLegacyGlyphsRtlKerning(data) as unknown as Record<
                        string,
                        unknown
                    >
                );
            }
        }
        this._docToken = retainRustDocToken(this._docHandle);
        registerRustDocForGC(this, this._docHandle);
    }

    /**
     * Rust `RustDocStore` handle backing this font in WASM linear memory.
     */
    get docHandle(): number {
        return this._docHandle;
    }

    /**
     * Stateless Rust-backed Proxy view over this font document (zero JS heap copy).
     */
    getRustDocView(): Babelfont.Font {
        return createRustDocRootView<Babelfont.Font>(this._docHandle);
    }

    private _doc(): Unsafe {
        return createRustDocRootView<Unsafe>(this._docHandle);
    }

    protected override get _currentData(): Babelfont.Font {
        return this._doc();
    }

    override toJSON(): Babelfont.Font {
        return this.getRustDocView();
    }

    get upm(): number {
        return this._doc().upm;
    }

    set upm(value: number) {
        this._setDataProp('upm', value);
    }

    get version(): [number, number] {
        return this._getLiveProp('version');
    }

    set version(value: [number, number]) {
        this._setDataProp('version', value);
    }

    get axes(): Axis[] | undefined {
        if (!this._doc().axes) return undefined;
        if (
            !this._axisWrappers ||
            this._axisWrappers.length !== this._doc().axes.length ||
            !this._axisWrappers.every((wrapper) =>
                wrapper.isBoundToArray(this._doc().axes!)
            )
        ) {
            this._axisWrappers = this._doc().axes.map(
                (_: Unsafe, i: number) => new Axis(this._doc().axes, i, this)
            );
        }
        return getReadOnlyCollectionValue(
            this._axisWrappers!,
            'Font.axes is a read-only collection view. Direct structural mutation is not supported.'
        );
    }

    set axes(value: Babelfont.Axis[] | Babelfont.Axis) {
        assertModelMutationAllowed();
        this._setDataProp('axes', value);
        this._axisWrappers = null;
    }

    get instances(): Instance[] | undefined {
        if (!this._doc().instances) return undefined;
        if (
            !this._instanceWrappers ||
            this._instanceWrappers.length !== this._doc().instances.length ||
            !this._instanceWrappers.every((wrapper) =>
                wrapper.isBoundToArray(this._doc().instances!)
            )
        ) {
            this._instanceWrappers = this._doc().instances.map(
                (_: Unsafe, i: number) =>
                    new Instance(this._doc().instances, i, this)
            );
        }
        return getReadOnlyCollectionValue(
            this._instanceWrappers!,
            'Font.instances is a read-only collection view. Direct structural mutation is not supported.'
        );
    }

    set instances(value: Babelfont.Instance[] | Babelfont.Instance) {
        assertModelMutationAllowed();
        this._setDataProp('instances', value);
        this._instanceWrappers = null;
    }

    get stations(): Station[] | undefined {
        const masters = this._doc().masters;
        if (!masters) return undefined;
        if (
            !this._stationWrappers ||
            this._stationWrappers.length !== masters.length ||
            (this._stationWrappers.length > 0 &&
                !this._stationWrappers[0].isBoundToArray(masters))
        ) {
            this._stationWrappers = masters.map(
                (_: Unsafe, i: number) => new Station(masters, i, this)
            );
        }
        if (
            this._stationsReadOnlySource !== this._stationWrappers ||
            !this._stationsReadOnly
        ) {
            this._stationsReadOnlySource = this._stationWrappers;
            this._stationsReadOnly = getReadOnlyCollectionValue(
                this._stationWrappers!,
                'Font.stations is a read-only collection view. Direct structural mutation is not supported.'
            );
        }
        return this._stationsReadOnly;
    }

    set stations(value: Babelfont.Master[] | Babelfont.Master) {
        assertModelMutationAllowed();
        this._setDataProp('masters', value);
        this._stationWrappers = null;
    }

    get glyphCount(): number {
        if (this._docHandle > 0) {
            return getRustDocBackend().doc_glyph_count(this._docHandle);
        }
        const glyphsData = this._doc().glyphs;
        return Array.isArray(glyphsData) ? glyphsData.length : 0;
    }

    private _getGlyphWrapperAtIndex(index: number): Glyph | undefined {
        if (index < 0) {
            return undefined;
        }
        const glyphsData = this._doc().glyphs;
        const glyphCount = this.glyphCount;
        if (index >= glyphCount) {
            return undefined;
        }
        if (
            this._glyphWrappers &&
            this._glyphWrappers.length === glyphCount &&
            this._glyphWrappersHandle === this._docHandle
        ) {
            return this._glyphWrappers[index];
        }
        return new Glyph(glyphsData, index, this);
    }

    get glyphs(): Glyph[] {
        const glyphsData = this._doc().glyphs;
        const glyphCount = getRustDocBackend().doc_glyph_count(this._docHandle);
        if (
            !this._glyphWrappers ||
            this._glyphWrappers.length !== glyphCount ||
            this._glyphWrappersHandle !== this._docHandle
        ) {
            const wrappers = new Array<Glyph>(glyphCount);
            for (let i = 0; i < glyphCount; i++) {
                wrappers[i] = new Glyph(glyphsData, i, this);
            }
            this._glyphWrappers = wrappers;
            this._glyphWrappersHandle = this._docHandle;
        }
        if (
            this._glyphsReadOnlySource !== this._glyphWrappers ||
            !this._glyphsReadOnly
        ) {
            this._glyphsReadOnlySource = this._glyphWrappers;
            this._glyphsReadOnly = getReadOnlyCollectionValue(
                this._glyphWrappers!,
                'Font.glyphs is a read-only collection view. Use addGlyph(), removeGlyph(), deleteGlyphs(), or duplicateGlyph() for structural edits.'
            );
        }
        return this._glyphsReadOnly;
    }

    private _advancedMetricsKeyCacheRev = -1;
    private _advancedMetricsKeyCacheVal = false;

    _hasAdvancedMetricsKeyOrBraceFallback(seeds: string[]): boolean {
        if (this._advancedMetricsKeyCacheRev === this._topologyVersion) {
            return this._advancedMetricsKeyCacheVal && seeds.length > 0;
        }
        const lookup = this._getFullMetricsKeyDependencyLookup();
        let found = false;
        for (const entries of lookup.keyedEntriesByGlyph.values()) {
            for (const entry of entries) {
                if (
                    entry.parsed.kind === 'reference' &&
                    entry.parsed.offsetY !== null
                ) {
                    found = true;
                    break;
                }
                const rawDrawing = entry.drawing?.toJSON();
                if (
                    rawDrawing &&
                    (isAssociatedFreeDrawing(rawDrawing) ||
                        hasDrawingLocation(rawDrawing))
                ) {
                    found = true;
                    break;
                }
            }
            if (found) break;
        }
        this._advancedMetricsKeyCacheRev = this._topologyVersion;
        this._advancedMetricsKeyCacheVal = found;
        return found && seeds.length > 0;
    }

    private _tryRunRustRecomposeCascade(
        seedGlyphNames: Iterable<string>,
        stationId?: string,
        options?: {
            allowedGlyphNames?: Set<string>;
            preserveGlyphNames?: Set<string>;
            skipSelfGlyphNames?: Set<string>;
        }
    ): Set<string> | null {
        if (this._docHandle <= 0) {
            return null;
        }
        const seeds: string[] = [];
        for (const name of seedGlyphNames) {
            if (typeof name === 'string' && name.length > 0) {
                seeds.push(name);
            }
        }
        if (seeds.length === 0) {
            return new Set();
        }
        const needsBridgeRecord = !canUseDirectRustCascade(this);
        // Check if any glyph in this font uses `@y` baseline-offset metrics keys
        // or free-drawing (brace-layer) metrics keys not yet in metrics.rs; if so,
        // let the caller fall back to TS for that rare case.
        if (this._hasAdvancedMetricsKeyOrBraceFallback(seeds)) {
            return null;
        }
        try {
            let mutated: string[] | null;
            if (needsBridgeRecord) {
                const bridge = getPatchSyncEngine() as {
                    getGlyphDocByIndex?: (glyphIdx: number) => unknown;
                    _glyphDocs?: Map<string, unknown>;
                } | null;
                const res = runRustRecomposeCascadeWithDiff(
                    this._docHandle,
                    seeds,
                    stationId,
                    0,
                    options
                );
                if (!res) {
                    return null;
                }
                mutated = res.mutated;
                const recordableDiffs = res.diffs
                    .map((diff) => {
                        const gName =
                            (diff as { glyphName?: string }).glyphName ??
                            getRustDocBackend().doc_get_str(
                                this._docHandle,
                                JSON.stringify([
                                    'glyphs',
                                    diff.glyphIdx,
                                    'name'
                                ])
                            );
                        const dId =
                            (diff as { layerId?: string }).layerId ??
                            getRustDocBackend().doc_get_str(
                                this._docHandle,
                                JSON.stringify([
                                    'glyphs',
                                    diff.glyphIdx,
                                    'layers',
                                    diff.layerIdx,
                                    'id'
                                ])
                            );
                        return gName && dId ? { diff, gName, dId } : null;
                    })
                    .filter(
                        (
                            item
                        ): item is {
                            diff: (typeof res.diffs)[number];
                            gName: string;
                            dId: string;
                        } => item !== null
                    );
                if (recordableDiffs.length > 0) {
                    withBridgeTransaction(
                        'Recompose',
                        'recomposition',
                        null,
                        () => {
                            for (const {
                                diff,
                                gName,
                                dId
                            } of recordableDiffs) {
                                const baseLayerPath: (string | number)[] = [
                                    'glyphs',
                                    gName,
                                    'layers',
                                    dId
                                ];
                                if (
                                    diff.oldWidth !== null &&
                                    diff.newWidth !== null
                                ) {
                                    recordPathChangeAndMarkDirty(
                                        [...baseLayerPath, 'width'],
                                        diff.oldWidth,
                                        diff.newWidth,
                                        this
                                    );
                                }
                                for (const [
                                    shapeIdx,
                                    oldT,
                                    newT
                                ] of diff.compDiffs) {
                                    recordPathChangeAndMarkDirty(
                                        [
                                            ...baseLayerPath,
                                            'shapes',
                                            shapeIdx,
                                            'transform'
                                        ],
                                        oldT,
                                        newT,
                                        this
                                    );
                                }
                                for (const [
                                    nodeId,
                                    oldXY,
                                    newXY
                                ] of diff.nodeDiffs) {
                                    recordPathChangeAndMarkDirty(
                                        [
                                            ...baseLayerPath,
                                            'nodePositionsById',
                                            nodeId
                                        ],
                                        oldXY,
                                        newXY,
                                        this
                                    );
                                }
                                for (const [
                                    anchorIdx,
                                    oldX,
                                    oldY,
                                    newX,
                                    newY
                                ] of diff.anchorDiffs) {
                                    if (oldX !== newX) {
                                        recordPathChangeAndMarkDirty(
                                            [
                                                ...baseLayerPath,
                                                'anchors',
                                                anchorIdx,
                                                'x'
                                            ],
                                            oldX,
                                            newX,
                                            this
                                        );
                                    }
                                    if (oldY !== newY) {
                                        recordPathChangeAndMarkDirty(
                                            [
                                                ...baseLayerPath,
                                                'anchors',
                                                anchorIdx,
                                                'y'
                                            ],
                                            oldY,
                                            newY,
                                            this
                                        );
                                    }
                                }
                            }
                        },
                        this
                    );
                }
            } else {
                mutated = runRustRecomposeCascade(
                    this._docHandle,
                    seeds,
                    stationId,
                    0,
                    options
                );
            }
            if (!mutated) {
                return null;
            }
            for (const name of mutated) {
                const glyph = this.findGlyph(name);
                if (glyph) {
                    for (const drawing of glyph.drawings || []) {
                        drawing.invalidateLayoutCache();
                    }
                }
            }
            return new Set(mutated);
        } catch {
            return null;
        }
    }

    private rebuildAutomaticComposites(
        changedGlyphNames?: Set<string>,
        options?: {
            skipSelfGlyphNames?: Set<string>;
            allowedGlyphNames?: Set<string>;
            preferredDrawingId?: string | null;
            preferredSourceGlyphName?: string | null;
            preserveGlyphNames?: Set<string>;
            stationId?: string;
        }
    ): Set<string> {
        const startedAt = performance.now();
        if (
            this._docHandle > 0 &&
            changedGlyphNames &&
            changedGlyphNames.size > 0
        ) {
            const preferredDrawingId = options?.preferredDrawingId ?? null;
            const preferredSourceGlyphName =
                options?.preferredSourceGlyphName ??
                (changedGlyphNames.values().next().value as string | null);
            const preferredStationId =
                preferredDrawingId && preferredSourceGlyphName
                    ? (this.findGlyph(preferredSourceGlyphName)
                          ?.findDrawingById(preferredDrawingId)
                          ?.getStation?.()?.id ?? undefined)
                    : undefined;
            const rustResult = this._tryRunRustRecomposeCascade(
                changedGlyphNames,
                preferredStationId,
                {
                    allowedGlyphNames: options?.allowedGlyphNames,
                    preserveGlyphNames: options?.preserveGlyphNames,
                    skipSelfGlyphNames: options?.skipSelfGlyphNames
                }
            );
            if (rustResult !== null) {
                recordCompileBenchRecomposition(
                    'rebuild',
                    performance.now() - startedAt,
                    { glyphCount: rustResult.size }
                );
                return rustResult;
            }
        }
        const rebuiltGlyphNames = new Set<string>();
        const queue =
            changedGlyphNames && changedGlyphNames.size > 0
                ? new Set(changedGlyphNames)
                : new Set(this._readResidentGlyphNames());
        const visitCounts = new Map<string, number>();
        const maxVisitsPerGlyph = 8;
        const preferredDrawingId = options?.preferredDrawingId ?? null;
        const preferredSourceGlyphName =
            options?.preferredSourceGlyphName ??
            (changedGlyphNames && changedGlyphNames.size > 0
                ? (changedGlyphNames.values().next().value as string | null)
                : null);
        const preferredSourceDrawing =
            preferredDrawingId && preferredSourceGlyphName
                ? this.findGlyph(preferredSourceGlyphName)?.findDrawingById(
                      preferredDrawingId
                  )
                : null;
        const sourceDataCache = new WeakMap<
            object,
            AutomaticCompositionSourceData
        >();

        while (queue.size > 0) {
            const nextGlyphName = queue.values().next().value as string;
            queue.delete(nextGlyphName);
            if (!nextGlyphName) {
                continue;
            }
            const nextVisits = (visitCounts.get(nextGlyphName) ?? 0) + 1;
            if (nextVisits > maxVisitsPerGlyph) {
                continue;
            }
            visitCounts.set(nextGlyphName, nextVisits);

            const candidateGlyphNames = new Set<string>([
                nextGlyphName,
                ...this.findDirectGlyphsUsingComponent(nextGlyphName)
            ]);

            for (const candidateGlyphName of candidateGlyphNames) {
                if (
                    options?.allowedGlyphNames &&
                    !options.allowedGlyphNames.has(candidateGlyphName)
                ) {
                    continue;
                }

                if (
                    (candidateGlyphName === nextGlyphName &&
                        options?.skipSelfGlyphNames?.has(candidateGlyphName)) ||
                    options?.preserveGlyphNames?.has(candidateGlyphName)
                ) {
                    continue;
                }

                const glyph = this.findGlyph(candidateGlyphName);
                if (!glyph) {
                    continue;
                }

                let glyphChanged = false;
                const changedDrawings: Drawing[] = [];
                const drawingsToRebuild = preferredDrawingId
                    ? [
                          candidateGlyphName === preferredSourceGlyphName
                              ? preferredSourceDrawing
                              : preferredSourceDrawing?.getMatchingDrawingOnGlyph?.(
                                    candidateGlyphName
                                ) || glyph.findDrawingById(preferredDrawingId)
                      ].filter((drawing): drawing is Drawing => !!drawing)
                    : glyph.drawings || [];
                for (const drawing of drawingsToRebuild) {
                    if (drawing.isAutomaticAlignedDrawing()) {
                        drawing.invalidateLayoutCache();
                        if (
                            drawing.rebuildAutomaticComposition(sourceDataCache)
                        ) {
                            glyphChanged = true;
                            changedDrawings.push(drawing);
                        }
                    }
                }

                if (!glyphChanged) {
                    continue;
                }

                for (const drawing of changedDrawings) {
                    sourceDataCache.delete(
                        drawing.getAutomaticCompositionSourceCacheKey()
                    );
                }

                rebuiltGlyphNames.add(candidateGlyphName);
                for (const dependentGlyphName of this.findDirectGlyphsUsingComponent(
                    candidateGlyphName
                )) {
                    if (
                        options?.allowedGlyphNames &&
                        !options.allowedGlyphNames.has(dependentGlyphName)
                    ) {
                        continue;
                    }

                    if (
                        (visitCounts.get(dependentGlyphName) ?? 0) <
                        maxVisitsPerGlyph
                    ) {
                        queue.add(dependentGlyphName);
                    }
                }
            }
        }

        recordCompileBenchRecomposition(
            'rebuild',
            performance.now() - startedAt,
            { glyphCount: rebuiltGlyphNames.size }
        );
        return rebuiltGlyphNames;
    }

    /**
     * Yjs / JSON merges can replace `glyph.data.layers` with new objects while
     * this font model (and its metrics-key dependency cache) stays alive.
     * Cached Drawing wrappers then point at orphaned records, so =| and other
     * keys mutate the wrong objects until a key write rebuilds the cache
     * (e.g. property-panel LSB set). Always rebind to the live drawing by id.
     */
    private rebindMetricsKeyDependencyEntry(
        entry: MetricsKeyDependencyEntry
    ): Drawing | null {
        const glyph = this.findGlyph(entry.glyphName);
        if (!glyph) {
            return null;
        }
        const drawingId = entry.drawingId || entry.drawing?.id;
        if (!drawingId) {
            return null;
        }
        const liveDrawing = glyph.findDrawingById(drawingId);
        if (!liveDrawing) {
            return null;
        }
        entry.glyph = glyph;
        entry.drawing = liveDrawing;
        entry.drawingId = drawingId;
        return liveDrawing;
    }

    private collectMetricsKeyDependencyEntries(options?: {
        allowedGlyphNames?: Set<string>;
    }): MetricsKeyDependencyEntry[] {
        // The unfiltered graph is cached; per-call scoping is a cheap filter.
        // Without this the whole font is re-walked and every key re-parsed on
        // each recomputeMetricsKeys() — once per pointer tick during a drag.
        const cached = this._metricsKeyDependencyEntries;
        if (cached === null) {
            const built = this._buildMetricsKeyDependencyEntries();
            this._metricsKeyDependencyLookup = null;
            this._metricsKeyDependencyEntries = built;
            const allowedGlyphNames = options?.allowedGlyphNames;
            if (!allowedGlyphNames) {
                return built;
            }
            return built.filter((entry) =>
                allowedGlyphNames.has(entry.glyphName)
            );
        }

        const allowedGlyphNames = options?.allowedGlyphNames;
        if (!allowedGlyphNames) {
            return cached;
        }
        // Fast O(|allowedGlyphNames|) lookup using the cached full graph
        // instead of scanning every metrics-key entry in the font on every tick.
        const fullLookup = this._getFullMetricsKeyDependencyLookup(cached);
        const scoped: MetricsKeyDependencyEntry[] = [];
        for (const glyphName of allowedGlyphNames) {
            const entriesForGlyph =
                fullLookup.keyedEntriesByGlyph.get(glyphName);
            if (entriesForGlyph) {
                for (const entry of entriesForGlyph) {
                    scoped.push(entry);
                }
            }
        }
        return scoped;
    }

    private _getFullMetricsKeyDependencyLookup(
        entries?: MetricsKeyDependencyEntry[]
    ): MetricsKeyDependencyLookup {
        if (this._metricsKeyDependencyLookup) {
            return this._metricsKeyDependencyLookup;
        }
        const resolvedEntries =
            entries ?? this.collectMetricsKeyDependencyEntries();
        const lookup = this.buildMetricsKeyDependencyLookup(resolvedEntries);
        if (this._metricsKeyDependencyEntries !== null) {
            this._metricsKeyDependencyLookup = lookup;
        }
        return lookup;
    }

    private _collectMetricsKeyEntriesForGlyph(
        glyph: Glyph,
        entries: MetricsKeyDependencyEntry[]
    ): void {
        for (const drawing of glyph.drawings || []) {
            if (drawing.is_background) {
                continue;
            }
            for (const side of ['left', 'right'] as SidebearingSide[]) {
                const key =
                    side === 'left'
                        ? drawing.leftMetricsKey || glyph.leftMetricsKey
                        : drawing.rightMetricsKey || glyph.rightMetricsKey;
                if (!key) {
                    continue;
                }

                const parsed = parseMetricsKey(this, key);
                if ('error' in parsed) {
                    continue;
                }

                const drawingId = drawing.id;
                if (!drawingId) {
                    continue;
                }

                entries.push({
                    drawing: drawing,
                    drawingId: drawingId,
                    glyph,
                    glyphName: glyph.name,
                    side,
                    parsed
                });
            }
        }
    }

    private _buildMetricsKeyDependencyEntries(): MetricsKeyDependencyEntry[] {
        const entries: MetricsKeyDependencyEntry[] = [];

        for (const glyph of this.glyphs) {
            this._collectMetricsKeyEntriesForGlyph(glyph, entries);
        }

        return entries;
    }

    private buildMetricsKeyDependencyLookup(
        entries: MetricsKeyDependencyEntry[]
    ): MetricsKeyDependencyLookup {
        const keyedEntriesByGlyph = new Map<
            string,
            MetricsKeyDependencyEntry[]
        >();
        const referencedEntriesByGlyph = new Map<
            string,
            MetricsKeyDependencyEntry[]
        >();
        const automaticOffsetEntriesByGlyph = new Map<
            string,
            MetricsKeyDependencyEntry[]
        >();

        for (const entry of entries) {
            appendMapArrayValue(keyedEntriesByGlyph, entry.glyphName, entry);

            if (entry.parsed.kind === 'automatic-offset') {
                appendMapArrayValue(
                    automaticOffsetEntriesByGlyph,
                    entry.glyphName,
                    entry
                );
                continue;
            }

            for (const referencedGlyphName of entry.parsed
                .referencedGlyphNames) {
                appendMapArrayValue(
                    referencedEntriesByGlyph,
                    referencedGlyphName,
                    entry
                );
            }
        }

        return {
            keyedEntriesByGlyph,
            referencedEntriesByGlyph,
            automaticOffsetEntriesByGlyph
        };
    }

    rebuildAutomaticCompositesForGlyphs(
        changedGlyphNames?: Set<string>,
        options?: {
            allowedGlyphNames?: Set<string>;
            preferredDrawingId?: string | null;
            preferredSourceGlyphName?: string | null;
            /** Glyphs left as they are; their dependents still rebuild. */
            preserveGlyphNames?: Set<string>;
            stationId?: string;
        }
    ): Set<string> {
        return this.rebuildAutomaticComposites(changedGlyphNames, options);
    }

    /**
     * Collect composite glyph names that reference any glyph matching a
     * kerning operand (`glyphName` or `@groupName`) via the reverse component
     * index.
     */
    private _collectCompositeCandidatesForKerningOperand(
        key: string,
        groups: Record<string, string[]> | undefined,
        reverseIndex: Map<string, Set<string>>
    ): ReadonlySet<string> {
        if (!key) {
            return new Set();
        }
        if (key.startsWith('@')) {
            const members = groups?.[key.slice(1)];
            if (!Array.isArray(members) || members.length === 0) {
                return new Set();
            }
            const candidates = new Set<string>();
            for (const member of members) {
                const users = reverseIndex.get(member);
                if (!users) {
                    continue;
                }
                for (const user of users) {
                    candidates.add(user);
                }
            }
            return candidates;
        }
        return reverseIndex.get(key) ?? new Set();
    }

    private rebuildAutomaticCompositesFromCandidates(
        candidateNames: Iterable<string>,
        predicate: (drawing: Drawing) => boolean
    ): Set<string> {
        const seeds = new Set<string>();
        for (const candidateName of candidateNames) {
            const glyph = this.findGlyph(candidateName);
            if (!glyph) {
                continue;
            }
            for (const drawing of glyph.drawings || []) {
                if (predicate(drawing)) {
                    seeds.add(glyph.name);
                    break;
                }
            }
        }
        if (seeds.size === 0) {
            return new Set();
        }
        const rebuiltGlyphNames = this.rebuildAutomaticComposites(seeds);
        if (rebuiltGlyphNames.size > 0) {
            this.recomputeMetricsKeys(rebuiltGlyphNames, {
                skipInitialAutomaticCompositeRebuild: true
            });
        }
        return rebuiltGlyphNames;
    }

    /**
     * Rebuild automatic ligatures whose unattached consecutive bases resolve
     * to this kerning pair (glyph or `@group` keys, overlay precedence).
     */
    rebuildAutomaticCompositesForKerningPair(
        firstKey: string,
        secondKey: string
    ): Set<string> {
        if (this._docHandle > 0 && canUseDirectRustCascade(this)) {
            try {
                const mutated = runRustRecomposeForKerningPair(
                    this._docHandle,
                    firstKey,
                    secondKey,
                    undefined,
                    0
                );
                if (mutated) {
                    for (const name of mutated) {
                        const glyph = this.findGlyph(name);
                        if (glyph) {
                            for (const drawing of glyph.drawings || []) {
                                drawing.invalidateLayoutCache();
                            }
                        }
                    }
                    return new Set(mutated);
                }
            } catch {
                // Fall back to TS path on partial mock fixtures.
            }
        }
        const reverseIndex = this._ensureReverseComponentIndex();
        const firstCandidates =
            this._collectCompositeCandidatesForKerningOperand(
                firstKey,
                this.first_kern_groups,
                reverseIndex
            );
        if (firstCandidates.size === 0) {
            return new Set();
        }
        const secondCandidates =
            this._collectCompositeCandidatesForKerningOperand(
                secondKey,
                this.second_kern_groups,
                reverseIndex
            );
        if (secondCandidates.size === 0) {
            return new Set();
        }
        const [smaller, larger] =
            firstCandidates.size <= secondCandidates.size
                ? [firstCandidates, secondCandidates]
                : [secondCandidates, firstCandidates];
        const sharedCandidates = [...smaller].filter((name) =>
            larger.has(name)
        );
        return this.rebuildAutomaticCompositesFromCandidates(
            sharedCandidates,
            (drawing) =>
                drawing.usesAutomaticLigatureKerningPair(firstKey, secondKey)
        );
    }

    /**
     * Rebuild automatic ligatures that use one of these glyphs as the
     * corresponding unattached-base operand after a kern-group membership edit.
     */
    rebuildAutomaticCompositesForKerningGroupMembership(
        pairSide: 'first' | 'second',
        glyphNames: Iterable<string>
    ): Set<string> {
        const normalizedGlyphNames = new Set<string>();
        for (const name of glyphNames) {
            if (typeof name === 'string' && name.length > 0) {
                normalizedGlyphNames.add(name);
            }
        }
        if (normalizedGlyphNames.size === 0) {
            return new Set();
        }
        if (this._docHandle > 0 && canUseDirectRustCascade(this)) {
            try {
                const mutated = runRustRecomposeForKerningGroupMembership(
                    this._docHandle,
                    Array.from(normalizedGlyphNames),
                    0
                );
                if (mutated) {
                    for (const name of mutated) {
                        const glyph = this.findGlyph(name);
                        if (glyph) {
                            for (const drawing of glyph.drawings || []) {
                                drawing.invalidateLayoutCache();
                            }
                        }
                    }
                    return new Set(mutated);
                }
            } catch {
                // Fall back to TS path on partial mock fixtures.
            }
        }
        const reverseIndex = this._ensureReverseComponentIndex();
        const candidateNames = new Set<string>();
        for (const name of normalizedGlyphNames) {
            const users = reverseIndex.get(name);
            if (!users) {
                continue;
            }
            for (const user of users) {
                candidateNames.add(user);
            }
        }
        if (candidateNames.size === 0) {
            return new Set();
        }
        return this.rebuildAutomaticCompositesFromCandidates(
            candidateNames,
            (drawing) =>
                drawing.usesAutomaticLigatureKerningGroupMembership(
                    pairSide,
                    normalizedGlyphNames
                )
        );
    }

    /**
     * Enable automatic alignment only on glyphs where every non-empty
     * foreground drawing preflights: the composition engine can place every
     * component (anchor attachment, unattached non-mark bases including
     * ligatures with LTR kerning, or a single non-mark component), and the
     * result matches stored translations and width on all of those drawings.
     * Manual components that would move, or drawings whose advance would
     * change, stay manual.
     *
     * `compositeGlyphCount` is how many glyphs have at least one component.
     * `convertedGlyphNames` is the subset that this run marked automatic.
     */
    preflightManualComponentConversion(): {
        convertibleGlyphNames: string[];
        compositeGlyphCount: number;
    } {
        if (this._docHandle > 0) {
            const rustPreflight = runRustPreflightManualComponentConversion(
                this._docHandle
            );
            if (rustPreflight) {
                return rustPreflight;
            }
        }
        const sourceDataCache = new WeakMap<
            object,
            AutomaticCompositionSourceData
        >();
        const convertibleGlyphNames: string[] = [];
        let compositeGlyphCount = 0;
        for (const glyph of this.glyphs) {
            const drawings = (glyph.drawings || []).filter(
                (drawing) =>
                    !drawing.is_background && (drawing.shapes?.length ?? 0) > 0
            );
            if (
                drawings.length === 0 ||
                !drawings.some((drawing) => drawing.components.length > 0)
            ) {
                continue;
            }
            compositeGlyphCount += 1;
            if (
                drawings.every((drawing) =>
                    drawing.isAutomaticAlignedDrawing()
                ) ||
                !drawings.every((drawing) =>
                    drawing.matchesAutomaticCompositionPreflight(
                        sourceDataCache
                    )
                )
            ) {
                continue;
            }
            convertibleGlyphNames.push(glyph.name);
        }
        return { convertibleGlyphNames, compositeGlyphCount };
    }

    convertMatchingManualComponentsToAutomatic(): {
        convertedGlyphNames: Set<string>;
        compositeGlyphCount: number;
    } {
        assertModelMutationAllowed();
        const preflight = this.preflightManualComponentConversion();
        const convertedGlyphNames = new Set<string>();
        const eligible = new Set(preflight.convertibleGlyphNames);
        const compositeGlyphCount = preflight.compositeGlyphCount;

        for (const glyph of this.glyphs) {
            if (!eligible.has(glyph.name)) {
                continue;
            }
            const drawings = (glyph.drawings || []).filter(
                (drawing) =>
                    !drawing.is_background && (drawing.shapes?.length ?? 0) > 0
            );

            let changed = false;
            for (const drawing of drawings) {
                if (drawing.isAutomaticAlignedDrawing()) {
                    continue;
                }
                for (const component of drawing.components) {
                    if (component.automaticAlignment) {
                        continue;
                    }
                    component.automaticAlignment = true;
                    changed = true;
                }
            }
            if (changed) {
                convertedGlyphNames.add(glyph.name);
            }
        }

        if (convertedGlyphNames.size > 0) {
            this.recomputeMetricsKeys(convertedGlyphNames);
        }
        return { convertedGlyphNames, compositeGlyphCount };
    }

    /**
     * Collect glyphs whose metrics keys / automatic-offset edges depend on the
     * given source glyphs, whether or not their stored sidebearings currently
     * need updating. Used by cascading commit so live-already-synced
     * dependents are still persisted into Yjs.
     */
    collectMetricsKeyDependentGlyphs(
        sourceGlyphNames: Iterable<string>
    ): Set<string> {
        const sources = new Set(
            Array.from(sourceGlyphNames).filter(
                (glyphName): glyphName is string =>
                    typeof glyphName === 'string' && glyphName.length > 0
            )
        );
        const dependentGlyphNames = new Set<string>();
        if (sources.size === 0) {
            return dependentGlyphNames;
        }

        const reverseComponentIndex = this._ensureReverseComponentIndex();
        const dependencyEntries = this.collectMetricsKeyDependencyEntries();
        const fullLookup =
            this._getFullMetricsKeyDependencyLookup(dependencyEntries);
        const automaticOffsetEntriesByGlyph =
            fullLookup.automaticOffsetEntriesByGlyph;

        const hasLiveAutomaticAlignedDrawing = (glyphName: string): boolean => {
            const autoEntries = automaticOffsetEntriesByGlyph.get(glyphName);
            if (
                autoEntries?.some((entry) =>
                    this.rebindMetricsKeyDependencyEntry(
                        entry
                    )?.isAutomaticAlignedDrawing()
                )
            ) {
                return true;
            }
            const glyph = this.findGlyph(glyphName);
            return Boolean(
                glyph?.drawings?.some(
                    (drawing) =>
                        !drawing.is_background &&
                        drawing.isAutomaticAlignedDrawing()
                )
            );
        };

        const visited = new Set<string>(sources);
        const queue: string[] = Array.from(sources);

        // Include any source glyph that itself has an active automatic-offset
        // dependency entry (matches prior direct-source behavior).
        for (const sourceGlyphName of sources) {
            const autoEntries =
                automaticOffsetEntriesByGlyph.get(sourceGlyphName);
            if (
                autoEntries?.some((entry) =>
                    this.rebindMetricsKeyDependencyEntry(
                        entry
                    )?.isAutomaticAlignedDrawing()
                )
            ) {
                dependentGlyphNames.add(sourceGlyphName);
            }
        }

        while (queue.length > 0) {
            const current = queue.shift() as string;

            // 1. Direct metrics-key references (e.g. n =l-5, a =n).
            const referencingEntries =
                fullLookup.referencedEntriesByGlyph.get(current);
            if (referencingEntries) {
                for (const entry of referencingEntries) {
                    if (!visited.has(entry.glyphName)) {
                        visited.add(entry.glyphName);
                        dependentGlyphNames.add(entry.glyphName);
                        queue.push(entry.glyphName);
                    }
                }
            }

            // 2. Automatic-aligned / automatic-offset component dependents
            //    (e.g. a -> adieresis, so multi-hop chains l -> n -> a -> adieresis
            //    and anything referencing adieresis are discovered transitively).
            const componentDependents = reverseComponentIndex.get(current);
            if (componentDependents) {
                for (const compGlyphName of componentDependents) {
                    if (
                        !visited.has(compGlyphName) &&
                        hasLiveAutomaticAlignedDrawing(compGlyphName)
                    ) {
                        visited.add(compGlyphName);
                        dependentGlyphNames.add(compGlyphName);
                        queue.push(compGlyphName);
                    }
                }
            }
        }

        return dependentGlyphNames;
    }

    /**
     * Return the transitive metrics-key prerequisites of glyphs that must be
     * recomposed live. A visible glyph can reference a hidden glyph through a
     * metrics key (for example a.ss03 =|n); its value is not correct until the
     * hidden reference and its own prerequisites have settled. The live
     * recomposition closure uses this to close its allowed mutation set before
     * running the same work queue as the all-scope commit path.
     */
    collectMetricsKeyPrerequisiteGlyphs(
        glyphNames: Iterable<string>
    ): Set<string> {
        const entriesByGlyph =
            this._getFullMetricsKeyDependencyLookup().keyedEntriesByGlyph;

        const prerequisites = new Set<string>();
        const pending = Array.from(glyphNames).filter(
            (glyphName): glyphName is string =>
                typeof glyphName === 'string' && glyphName.length > 0
        );
        const visited = new Set<string>(pending);

        while (pending.length > 0) {
            const glyphName = pending.shift() as string;
            for (const entry of entriesByGlyph.get(glyphName) || []) {
                for (const referencedGlyphName of entry.parsed
                    .referencedGlyphNames) {
                    if (!visited.has(referencedGlyphName)) {
                        visited.add(referencedGlyphName);
                        prerequisites.add(referencedGlyphName);
                        pending.push(referencedGlyphName);
                    }
                }
            }
            const glyph = this.findGlyph(glyphName);
            for (const drawing of glyph?.drawings || []) {
                if (!drawing.isAutomaticAlignedDrawing()) {
                    continue;
                }
                for (const component of drawing.components || []) {
                    const refName = component.reference;
                    if (refName && !visited.has(refName)) {
                        visited.add(refName);
                        prerequisites.add(refName);
                        pending.push(refName);
                    }
                }
            }
        }

        return prerequisites;
    }

    recomputeMetricsKeys(
        changedGlyphNames?: Set<string>,
        options?: {
            allowedGlyphNames?: Set<string>;
            skipAutomaticCompositeRebuild?: boolean;
            /** The caller already rebuilt automatic composites for the initial
             *  sources, but metric-induced changes must still rebuild their
             *  own automatic dependents. */
            skipInitialAutomaticCompositeRebuild?: boolean;
            /** Glyphs whose sidebearings stay as they are; glyphs keyed to
             *  them still follow them. */
            preserveGlyphNames?: Set<string>;
            stationId?: string;
        }
    ): Set<string> {
        if (this._isRecomputingMetricsKeys) {
            return new Set();
        }

        this._isRecomputingMetricsKeys = true;
        const recomputedGlyphNames = new Set<string>();
        const skipCompositeRebuild = !!options?.skipAutomaticCompositeRebuild;
        const skipInitialAutomaticCompositeRebuild =
            !!options?.skipInitialAutomaticCompositeRebuild;
        const preserveGlyphNames = options?.preserveGlyphNames;
        try {
            if (
                this._docHandle > 0 &&
                changedGlyphNames &&
                changedGlyphNames.size > 0 &&
                !skipCompositeRebuild
            ) {
                const rustResult = this._tryRunRustRecomposeCascade(
                    changedGlyphNames,
                    options?.stationId,
                    {
                        allowedGlyphNames: options?.allowedGlyphNames,
                        preserveGlyphNames: options?.preserveGlyphNames
                    }
                );
                if (rustResult !== null) {
                    return rustResult;
                }
            }
            const allowedGlyphNames = options?.allowedGlyphNames;
            const filterGlyphNames = (
                glyphNames: Iterable<string>
            ): Set<string> =>
                new Set(
                    Array.from(glyphNames).filter(
                        (glyphName): glyphName is string =>
                            typeof glyphName === 'string' &&
                            glyphName.length > 0 &&
                            (!allowedGlyphNames ||
                                allowedGlyphNames.has(glyphName))
                    )
                );
            const skipSelfAutomaticRebuildGlyphNames = new Set<string>();
            const initialGlyphNames =
                changedGlyphNames && changedGlyphNames.size > 0
                    ? filterGlyphNames(changedGlyphNames)
                    : filterGlyphNames(this._readResidentGlyphNames());

            const dependencyLookup = allowedGlyphNames
                ? this.buildMetricsKeyDependencyLookup(
                      this.collectMetricsKeyDependencyEntries({
                          allowedGlyphNames
                      })
                  )
                : this._getFullMetricsKeyDependencyLookup();
            const reverseComponentIndex = this._ensureReverseComponentIndex();
            // Fast O(1) exit when the edited glyph(s) have no metrics keys,
            // no metrics-key dependents, no component dependents, and are not
            // themselves automatic-aligned composite glyphs (clearing an
            // override key on a composite still needs rebuildAutomaticComposites).
            if (changedGlyphNames && changedGlyphNames.size > 0) {
                let anyWork = false;
                for (const name of initialGlyphNames) {
                    if (
                        dependencyLookup.keyedEntriesByGlyph.has(name) ||
                        dependencyLookup.referencedEntriesByGlyph.has(name) ||
                        (reverseComponentIndex.get(name)?.size ?? 0) > 0 ||
                        this.findGlyph(name)?.drawings?.some((d) =>
                            d.isAutomaticAlignedDrawing()
                        )
                    ) {
                        anyWork = true;
                        break;
                    }
                }
                if (!anyWork) {
                    return recomputedGlyphNames;
                }
            }
            const getDirectComponentDependents = (
                glyphName: string
            ): string[] => {
                const dependentGlyphNames =
                    reverseComponentIndex.get(glyphName);
                if (!dependentGlyphNames || dependentGlyphNames.size === 0) {
                    return [];
                }

                return Array.from(dependentGlyphNames).filter(
                    (dependentGlyphName) =>
                        !allowedGlyphNames ||
                        allowedGlyphNames.has(dependentGlyphName)
                );
            };
            const pendingGlyphNames: string[] = [];
            const queuedGlyphNames = new Set<string>();
            const processedGlyphCounts = new Map<string, number>();
            const maxGlyphVisits = Math.max(
                (allowedGlyphNames?.size ?? this.glyphs.length) * 2,
                8
            );
            let warnedAboutMetricsKeyCascade = false;

            const enqueueGlyphName = (glyphName: string | null | undefined) => {
                if (
                    !glyphName ||
                    (allowedGlyphNames && !allowedGlyphNames.has(glyphName)) ||
                    queuedGlyphNames.has(glyphName)
                ) {
                    return;
                }

                pendingGlyphNames.push(glyphName);
                queuedGlyphNames.add(glyphName);
            };

            const recordChangedGlyph = (
                glyphName: string,
                changedOnlyByAutomaticOffset: boolean,
                enqueueForPropagation: boolean
            ) => {
                recomputedGlyphNames.add(glyphName);
                if (enqueueForPropagation) {
                    enqueueGlyphName(glyphName);
                }
                if (changedOnlyByAutomaticOffset) {
                    skipSelfAutomaticRebuildGlyphNames.add(glyphName);
                    return;
                }
                skipSelfAutomaticRebuildGlyphNames.delete(glyphName);
            };

            for (const glyphName of initialGlyphNames) {
                enqueueGlyphName(glyphName);
            }

            // When skipping full automatic-composite rebuild (sidebearing fast
            // path), still rebuild composites for the initially changed glyphs
            // so that the source glyph's own composites stay in sync. Skip
            // only the downstream cascade rebuilds that are expensive and
            // unnecessary when only sidebearing widths have changed.
            if (!skipInitialAutomaticCompositeRebuild) {
                for (const glyphName of skipCompositeRebuild
                    ? this.rebuildAutomaticComposites(initialGlyphNames, {
                          skipSelfGlyphNames: new Set<string>(),
                          allowedGlyphNames,
                          preserveGlyphNames
                      })
                    : this.rebuildAutomaticComposites(initialGlyphNames, {
                          skipSelfGlyphNames:
                              skipSelfAutomaticRebuildGlyphNames,
                          allowedGlyphNames,
                          preserveGlyphNames
                      })) {
                    recomputedGlyphNames.add(glyphName);
                    enqueueGlyphName(glyphName);
                }
            } else {
                // Caller already rebuilt automatic composites for initialGlyphNames;
                // enqueue those composites so keyed glyphs referencing them still
                // recompute (e.g. a -> adieresis -> x (=adieresis)).
                for (const dependentGlyphName of this.collectComponentDependentGlyphs(
                    initialGlyphNames
                )) {
                    if (
                        allowedGlyphNames &&
                        !allowedGlyphNames.has(dependentGlyphName)
                    ) {
                        continue;
                    }
                    const depGlyph = this.findGlyph(dependentGlyphName);
                    if (
                        depGlyph?.drawings?.some((d) =>
                            d.isAutomaticAlignedDrawing()
                        )
                    ) {
                        enqueueGlyphName(dependentGlyphName);
                    }
                }
            }

            if (dependencyLookup.keyedEntriesByGlyph.size === 0) {
                return recomputedGlyphNames;
            }

            while (pendingGlyphNames.length > 0) {
                const changedGlyphName = pendingGlyphNames.shift() as string;
                queuedGlyphNames.delete(changedGlyphName);

                const nextProcessedGlyphCount =
                    (processedGlyphCounts.get(changedGlyphName) || 0) + 1;
                processedGlyphCounts.set(
                    changedGlyphName,
                    nextProcessedGlyphCount
                );
                if (nextProcessedGlyphCount > maxGlyphVisits) {
                    if (!warnedAboutMetricsKeyCascade) {
                        warnedAboutMetricsKeyCascade = true;
                        console.warn(
                            '[MetricsKeys] Bailing out of a repeated metrics-key cascade',
                            {
                                seedGlyphNames: [...initialGlyphNames],
                                repeatedGlyphName: changedGlyphName,
                                maxGlyphVisits
                            }
                        );
                    }
                    continue;
                }

                const directComponentDependents = new Set(
                    getDirectComponentDependents(changedGlyphName)
                );
                const candidateEntries = new Set<MetricsKeyDependencyEntry>([
                    ...(dependencyLookup.keyedEntriesByGlyph.get(
                        changedGlyphName
                    ) || []),
                    ...(dependencyLookup.referencedEntriesByGlyph.get(
                        changedGlyphName
                    ) || [])
                ]);

                for (const dependentGlyphName of directComponentDependents) {
                    for (const entry of dependencyLookup.automaticOffsetEntriesByGlyph.get(
                        dependentGlyphName
                    ) || []) {
                        candidateEntries.add(entry);
                    }
                }

                const changedGlyphStates = new Map<
                    string,
                    { changedOnlyByAutomaticOffset: boolean }
                >();

                for (const entry of candidateEntries) {
                    if (preserveGlyphNames?.has(entry.glyphName)) {
                        continue;
                    }
                    const liveDrawing =
                        this.rebindMetricsKeyDependencyEntry(entry);
                    if (!liveDrawing) {
                        continue;
                    }

                    const shouldRecompute =
                        entry.parsed.kind === 'automatic-offset'
                            ? entry.glyphName === changedGlyphName ||
                              directComponentDependents.has(entry.glyphName)
                            : entry.glyphName === changedGlyphName ||
                              entry.parsed.referencedGlyphNames.includes(
                                  changedGlyphName
                              );
                    if (!shouldRecompute) {
                        continue;
                    }

                    const resolution = liveDrawing.resolveMetricsKey(
                        entry.side
                    );
                    const applied = getAppliedMetricsKeySidebearing(
                        liveDrawing,
                        entry.side,
                        resolution
                    );
                    const currentValue =
                        entry.side === 'left'
                            ? liveDrawing.lsb
                            : liveDrawing.rsb;
                    if (
                        applied.error ||
                        applied.value === null ||
                        Math.abs(currentValue - applied.value) <=
                            METRIC_UPDATE_EPSILON
                    ) {
                        continue;
                    }

                    if (!liveDrawing.isAutomaticAlignedDrawing()) {
                        liveDrawing.setDirectSidebearing(
                            entry.side,
                            applied.value
                        );
                    } else {
                        // Automatic drawings are mutation-owned exclusively by
                        // rebuildAutomaticComposition. Never translate/bake
                        // their contents from the metrics fast path — that
                        // fights logical =+/- storage and live/commit parity.
                        continue;
                    }

                    const previousState = changedGlyphStates.get(
                        entry.glyphName
                    );
                    changedGlyphStates.set(entry.glyphName, {
                        changedOnlyByAutomaticOffset:
                            previousState?.changedOnlyByAutomaticOffset !==
                            false
                                ? entry.parsed.kind === 'automatic-offset'
                                : false
                    });
                }

                for (const [glyphName, glyphState] of changedGlyphStates) {
                    recordChangedGlyph(
                        glyphName,
                        glyphState.changedOnlyByAutomaticOffset,
                        glyphName !== changedGlyphName
                    );

                    if (skipCompositeRebuild) {
                        continue;
                    }

                    for (const rebuiltGlyphName of this.rebuildAutomaticComposites(
                        new Set([glyphName]),
                        {
                            skipSelfGlyphNames:
                                skipSelfAutomaticRebuildGlyphNames,
                            allowedGlyphNames,
                            preserveGlyphNames
                        }
                    )) {
                        recomputedGlyphNames.add(rebuiltGlyphName);
                        enqueueGlyphName(rebuiltGlyphName);
                    }
                }
            }

            return recomputedGlyphNames;
        } finally {
            this._isRecomputingMetricsKeys = false;
        }
    }

    get note(): string | undefined {
        return this._doc().note;
    }

    set note(value: string | undefined) {
        this._setDataProp('note', value);
    }

    get date(): string {
        return this._doc().date;
    }

    set date(value: string) {
        this._setDataProp('date', value);
    }

    /**
     * OpenType name table. Fields are attributes (`family_name`,
     * `preferred_subfamily_name`, `full_name`, `copyright`, `unique_id`,
     * `version`, `postscript_name`, `trademark`, `manufacturer`, `designer`,
     * `description`, `manufacturer_url`, `designer_url`, `license`,
     * `license_url`, `typographic_family`, `typographic_subfamily`,
     * `compatible_full_name`, `sample_text`, `postscript_cid_name`,
     * `wws_family_name`, `wws_subfamily_name`,
     * `variations_postscript_name_prefix`). Access language tags as attributes
     * (`font.names.family_name.dflt`). Do not use `.get()`.
     * @example
     * print(font.names.family_name.dflt)
     * font.names.family_name.dflt = "My Family"
     */
    get names(): Babelfont.Names {
        return this._getLiveProp('names');
    }

    set names(value: Babelfont.Names) {
        this._setDataProp('names', value);
    }

    /**
     * Font-wide OpenType table overrides as a live dict (not a list).
     * Known keys include `head_flags`, `head_lowest_rec_ppem`,
     * `os2_us_weight_class`, `os2_us_width_class`, `os2_fs_type`,
     * `os2_family_class`, `os2_panose`, `os2_unicode_range1`–`4`,
     * `os2_vendor_id`, `os2_fs_selection`, `os2_code_page_range1`/`2`,
     * `cff_blue_values`, `cff_other_blues`, `cff_family_blues`,
     * `cff_family_other_blues`, `cff_stem_snap_h`, `cff_stem_snap_v`.
     * Station-varying metrics belong on `Station.metrics`, not here.
     * @example
     * font.custom_ot_values.os2_us_weight_class = 400
     */
    get custom_ot_values(): Babelfont.CustomOTValues | undefined {
        return this._getLiveProp('custom_ot_values');
    }

    set custom_ot_values(value: Babelfont.CustomOTValues | undefined) {
        this._setDataProp('custom_ot_values', value);
    }

    /**
     * Unicode Variation Sequences mapped to glyph names. Nested as
     * selector codepoint → unicode → glyph name when present.
     */
    get variation_sequences():
        Record<number, Record<number, string>> | undefined {
        return this._getLiveProp('variation_sequences');
    }

    set variation_sequences(
        value: Record<number, Record<number, string>> | undefined
    ) {
        this._setDataProp('variation_sequences', value);
    }

    /**
     * OpenType features as a live dict with `classes`, `prefixes`, `features`,
     * and optional `include_paths`. Class/prefix values are `{ code, automatic? }`.
     * `features` is a list of `[tag, code_dict]` pairs. Class names have no
     * leading `@`.
     * @example
     * font.features.classes["vowels"].code
     * font.features.features[0][0]  # feature tag
     */
    get features(): Babelfont.Features {
        return getPreciseLiveMutableValue(
            this.getPath().concat('features'),
            this._doc().features,
            () => this._doc().features,
            this
        );
    }

    set features(value: Babelfont.Features) {
        this._setDataProp('features', value);
    }

    /**
     * Kerning groups for the first (left, in LTR) operand: group name (no `@`)
     * → glyph names. Generally keyed by the glyph's *right-side* profile.
     */
    get first_kern_groups(): Record<string, string[]> | undefined {
        return this._getLiveProp('first_kern_groups');
    }

    private _setKernGroups(
        side: 'first' | 'second',
        value: Record<string, string[]> | undefined
    ): void {
        const prop =
            side === 'first' ? 'first_kern_groups' : 'second_kern_groups';
        const old = this._setDataProp(prop, value);
        if (suppressModelRecordingDepth === 0) {
            const changed = collectChangedKerningGroupMembers(old, value);
            if (changed.size > 0) {
                this.rebuildAutomaticCompositesForKerningGroupMembership(
                    side,
                    changed
                );
            }
        }
    }

    set first_kern_groups(value: Record<string, string[]> | undefined) {
        this._setKernGroups('first', value);
    }

    /**
     * Kerning groups for the second (right, in LTR) operand: group name (no `@`)
     * → glyph names. Generally keyed by the glyph's *left-side* profile.
     */
    get second_kern_groups(): Record<string, string[]> | undefined {
        return this._getLiveProp('second_kern_groups');
    }

    set second_kern_groups(value: Record<string, string[]> | undefined) {
        this._setKernGroups('second', value);
    }

    /**
     * Read one font-scoped plugin setting. Missing and invalid values return
     * `undefined` so the caller can use the plugin default.
     */
    getPluginSetting(pluginId: string, settingId: string): unknown {
        return readPluginSettingValue(this, pluginId, settingId);
    }

    /**
     * Write one font-scoped plugin setting as its own undoable edit.
     */
    setPluginSetting(
        pluginId: string,
        settingId: string,
        value: unknown
    ): void {
        writePluginSettingInTransaction(this, pluginId, settingId, value);
    }

    /**
     * Whether Counterpunch regenerates automatic OpenType features after glyph
     * operations. An unset font infers it from existing generator stamps.
     */
    get counterpunchManagesFeatures(): boolean {
        const stored = this._doc().format_specific?.[AUTOMATIC_FEATURES_KEY];
        if (typeof stored === 'boolean') {
            return stored;
        }
        const features = this._doc().features;
        if (!features) {
            return false;
        }
        const stamped = (entry: Babelfont.PossiblyAutomaticCode | undefined) =>
            !!entry?.format_specific &&
            GENERATOR_STAMP_KEY in entry.format_specific;
        const blocks: Babelfont.PossiblyAutomaticCode[] = [
            ...Object.values(features.classes || {}),
            ...Object.values(features.prefixes || {}),
            ...(features.features || []).map(
                (entry: [string, Babelfont.PossiblyAutomaticCode]) => entry[1]
            )
        ];
        return blocks.some(stamped);
    }

    /** Set the switch as an undoable edit. */
    setCounterpunchManagesFeatures(on: boolean): void {
        if (this._doc().format_specific?.[AUTOMATIC_FEATURES_KEY] === on) {
            return;
        }
        this.format_specific = {
            ...(this._doc().format_specific || {}),
            [AUTOMATIC_FEATURES_KEY]: on
        };
    }

    get source(): string | null {
        return this._doc().source;
    }

    set source(value: string | null) {
        this._setDataProp('source', value);
    }

    /**
     * Find a glyph by name
     * @example
     * glyph = font.findGlyph("A")
     * if glyph:
     *     print(glyph.name)
     */
    findGlyph(name: string): Glyph | undefined {
        const index = this.findGlyphIndex(name);
        return index >= 0 ? this.glyphs[index] : undefined;
    }

    /** Index of the first glyph named `name` in Rust `RustDocStore`, or -1. */
    private findGlyphIndex(name: string): number {
        // PM-10: Guard non-string/empty names before crossing wasm-bindgen's
        // passStringToWasm0, which throws `Cannot read properties of undefined
        // (reading 'length')` if a caller passes undefined/null.
        if (typeof name !== 'string' || !name) {
            return -1;
        }
        return getRustDocBackend().doc_glyph_index_by_name(
            this._docHandle,
            name
        );
    }

    /** Drop the codepoint index; structural glyph edits and renames call this. */
    private invalidateGlyphNameIndex(): void {
        glyphCodepointIndexCache.delete(this);
    }

    private _readResidentGlyphNames(): string[] {
        if (this._docHandle > 0) {
            try {
                const raw = getRustDocBackend().doc_glyph_names_json(
                    this._docHandle
                );
                const parsed = JSON.parse(raw);
                if (Array.isArray(parsed)) {
                    return parsed as string[];
                }
            } catch {
                // Fall back to proxy traversal if handle is invalid
            }
        }
        const data = this._doc() as Unsafe;
        const out: string[] = [];
        for (const glyph of data.glyphs || []) {
            if (typeof glyph?.name === 'string' && glyph.name.length > 0) {
                out.push(glyph.name);
            }
        }
        return out;
    }

    /**
     * All known glyph names across resident glyphs, sparse `glyphOrder`,
     * `glyphCatalog`, and the active `PatchSyncEngine` catalog (when this font
     * is the active font model).
     */
    _allKnownGlyphNames(): Set<string> {
        const names = new Set<string>();
        for (const name of this._readResidentGlyphNames()) {
            if (typeof name === 'string' && name.length > 0) {
                names.add(name);
            }
        }
        const activeFontModel =
            typeof window !== 'undefined'
                ? (window as unknown as { currentFontModel?: unknown })
                      .currentFontModel
                : undefined;
        let usedLiveBridgeCatalog = false;
        if (
            !activeFontModel ||
            activeFontModel === this ||
            (activeFontModel as { docHandle?: number }).docHandle ===
                this._docHandle
        ) {
            const bridge = getPatchSyncEngine();
            const liveCatalogNames = bridge?.listLiveCatalogGlyphNames?.();
            if (
                Array.isArray(liveCatalogNames) &&
                liveCatalogNames.length > 0
            ) {
                usedLiveBridgeCatalog = true;
                for (const name of liveCatalogNames) {
                    if (typeof name === 'string' && name.length > 0) {
                        names.add(name);
                    }
                }
            }
        }
        if (!usedLiveBridgeCatalog) {
            const data = this._doc() as Unsafe;
            const rawGlyphOrder = data.glyphOrder;
            const glyphOrder =
                rawGlyphOrder && typeof rawGlyphOrder === 'object'
                    ? ((
                          rawGlyphOrder as { toJSON?: () => unknown }
                      ).toJSON?.() ?? rawGlyphOrder)
                    : rawGlyphOrder;
            if (Array.isArray(glyphOrder)) {
                for (const name of glyphOrder) {
                    if (typeof name === 'string' && name.length > 0) {
                        names.add(name);
                    }
                }
            }
            const rawCatalog = data.glyphCatalog;
            const catalog =
                rawCatalog && typeof rawCatalog === 'object'
                    ? ((rawCatalog as { toJSON?: () => unknown }).toJSON?.() ??
                      rawCatalog)
                    : rawCatalog;
            if (catalog && typeof catalog === 'object') {
                for (const entry of Object.values(
                    catalog as Record<string, Unsafe>
                )) {
                    if (
                        entry &&
                        typeof entry === 'object' &&
                        entry.deleted !== true &&
                        typeof entry.name === 'string' &&
                        entry.name.length > 0
                    ) {
                        names.add(entry.name);
                    }
                }
            }
        }
        return names;
    }

    /** True if `name` is held by any resident or unhydrated catalog glyph. */
    _hasKnownGlyphName(name: string): boolean {
        if (!name) {
            return false;
        }
        if (this.findGlyphIndex(name) >= 0) {
            return true;
        }
        return this._allKnownGlyphNames().has(name);
    }

    /**
     * Lightweight `{ name, codepoints }` descriptors for unhydrated sparse
     * catalog glyphs so read-only feature generators see the full font
     * inventory without hydrating every glyph shard.
     */
    _listSparseCatalogGlyphs(): Array<{ name: string; codepoints: number[] }> {
        const data = this._doc() as Unsafe;
        const rawCatalog = data?.glyphCatalog;
        const catalog =
            rawCatalog && typeof rawCatalog === 'object'
                ? ((rawCatalog as { toJSON?: () => unknown }).toJSON?.() ??
                  rawCatalog)
                : rawCatalog;
        if (!catalog || typeof catalog !== 'object') {
            return [];
        }
        const residentNames = new Set<string>();
        for (const name of this._readResidentGlyphNames()) {
            if (typeof name === 'string' && name.length > 0) {
                residentNames.add(name);
            }
        }
        const knownNames = this._allKnownGlyphNames();
        const result: Array<{ name: string; codepoints: number[] }> = [];
        const seen = new Set<string>();
        for (const entry of Object.values(catalog as Record<string, Unsafe>)) {
            if (
                !entry ||
                typeof entry !== 'object' ||
                entry.deleted === true ||
                typeof entry.name !== 'string' ||
                !entry.name.length ||
                residentNames.has(entry.name) ||
                seen.has(entry.name) ||
                !knownNames.has(entry.name)
            ) {
                continue;
            }
            seen.add(entry.name);
            const codepoints = Array.isArray(entry.codepoints)
                ? entry.codepoints.filter(
                      (cp: unknown): cp is number =>
                          typeof cp === 'number' && Number.isFinite(cp)
                  )
                : [];
            result.push({ name: entry.name, codepoints });
        }
        return result;
    }

    /**
     * Rename glyphs and every font-owned reference to them in one undoable
     * transaction. The mapping is simultaneous, so swaps are safe.
     * `referenceRewires` is the Rename Glyph(s) dialog's optional plan:
     * for glyphs in the rename set, component bases and metrics keys that
     * are not themselves being renamed are rewritten to those targets.
     */
    renameGlyphs(
        renameMap: GlyphRenameMap,
        options?: GlyphRenameOptions
    ): void {
        assertModelMutationAllowed();
        const renames = new Map(
            Array.from(renameMap).filter(
                ([oldName, newName]) => oldName !== newName
            )
        );
        if (renames.size === 0) return;

        const existingNames = [...this._allKnownGlyphNames()];
        assertGlyphRenamePreflight(renames, existingNames);
        // Only loaded glyphs get their references rewritten: a rename in a
        // partially loaded font waits until every glyph using it is loaded.
        const bridgeForSparse = getPatchSyncEngine();
        const sparseBlockers =
            bridgeForSparse?.hasSparseWorkingSet?.() &&
            typeof bridgeForSparse.listSparseWriteBlockers === 'function'
                ? bridgeForSparse.listSparseWriteBlockers([...renames.keys()])
                : sparseRenameBlockers(renames.keys());
        if (sparseBlockers.length) {
            throw new Error(sparseRenameBlockedMessage(sparseBlockers));
        }

        const replaceName = (value: string): string =>
            renames.get(value) || value;
        const replaceMetricsKey = (
            value: string | undefined,
            lookup: (glyphName: string) => string | undefined
        ): string | undefined => {
            if (!value) return value;
            const parsed = parseMetricsKey(this, value);
            if (
                'error' in parsed ||
                parsed.kind !== 'reference' ||
                !parsed.glyphName
            ) {
                return value;
            }
            const newName = lookup(parsed.glyphName);
            if (!newName || newName === parsed.glyphName) return value;
            // Rewrite only the parsed glyph-name segment so prefixes like AA
            // are never disturbed when renaming A.
            let body = value.trim();
            let prefix = '';
            if (body.startsWith('==')) {
                prefix = '==';
                body = body.slice(2);
            } else if (body.startsWith('=')) {
                prefix = '=';
                body = body.slice(1);
            }
            let mirror = '';
            if (body.startsWith('|')) {
                mirror = '|';
                body = body.slice(1);
            }
            if (!body.startsWith(parsed.glyphName)) {
                return value;
            }
            return `${prefix}${mirror}${newName}${body.slice(parsed.glyphName.length)}`;
        };
        const replaceFeatureCode = (code: string): string => {
            // Glyph names are identifiers in feature source; preserve comments,
            // class references, and surrounding punctuation verbatim.
            return code.replace(
                /#[^\n]*|@[A-Za-z0-9_.-]+|[A-Za-z0-9_.-]+/g,
                (token) =>
                    token.startsWith('#') || token.startsWith('@')
                        ? token
                        : replaceName(token)
            );
        };

        withBridgeTransaction(
            'Rename glyphs',
            'model-edit',
            null,
            () => {
                assertModelMutationAllowed();
                // Preflight before any model writes — withBridgeTransaction commits
                // buffered ops in `finally` even when the body throws.
                if (isModelTrackChangesEnabled(this)) {
                    const bridge = getPatchSyncEngine();
                    if (bridge && typeof bridge.hasGlyphInYDoc === 'function') {
                        for (const oldName of renames.keys()) {
                            if (!bridge.hasGlyphInYDoc(oldName)) {
                                throw new Error(
                                    `Cannot rename glyph "${oldName}".`
                                );
                            }
                        }
                    }
                }

                const glyphsData = this._doc().glyphs;
                const glyphCount = Array.isArray(glyphsData)
                    ? glyphsData.length
                    : 0;
                for (let i = 0; i < glyphCount; i++) {
                    const rawGlyphEntry = glyphsData[i];
                    const rawGlyph =
                        typeof rawGlyphEntry?.toJSON === 'function'
                            ? rawGlyphEntry.toJSON()
                            : rawGlyphEntry;
                    if (!rawGlyph || typeof rawGlyph !== 'object') {
                        continue;
                    }
                    const glyphName =
                        typeof rawGlyph.name === 'string' ? rawGlyph.name : '';
                    const rewire = renames.has(glyphName)
                        ? options?.referenceRewires?.get(glyphName)
                        : undefined;
                    const lookup = (name: string): string | undefined =>
                        rewire?.get(name) ?? renames.get(name);
                    const replaceGlyphRef = (value: string): string =>
                        lookup(value) || value;
                    const replaceGlyphMetricsKey = (
                        value: string | undefined
                    ): string | undefined => replaceMetricsKey(value, lookup);

                    const hits = scanRawGlyphForReferenceHits(
                        rawGlyph,
                        (key) => replaceGlyphMetricsKey(key) !== key,
                        (ref) => replaceGlyphRef(ref) !== ref,
                        true
                    );
                    const glyphMetricsChanged =
                        hits.glyphLeftHit || hits.glyphRightHit;
                    const drawingNeedsRewrite =
                        hits.drawingMetricsKeyHit || hits.componentRefHit;

                    if (!glyphMetricsChanged && !drawingNeedsRewrite) {
                        continue;
                    }

                    const glyph = this._getGlyphWrapperAtIndex(i);
                    if (!glyph) {
                        continue;
                    }
                    if (glyphMetricsChanged) {
                        const currentLeftKey = glyph.leftMetricsKey;
                        const leftMetricsKey =
                            replaceGlyphMetricsKey(currentLeftKey);
                        if (leftMetricsKey !== currentLeftKey) {
                            glyph.leftMetricsKey = leftMetricsKey;
                        }
                        const currentRightKey = glyph.rightMetricsKey;
                        const rightMetricsKey =
                            replaceGlyphMetricsKey(currentRightKey);
                        if (rightMetricsKey !== currentRightKey) {
                            glyph.rightMetricsKey = rightMetricsKey;
                        }
                    }
                    if (drawingNeedsRewrite) {
                        // Glyph.drawings hides backgrounds; Glyphs fonts often keep
                        // composite refs only there (e.g. Fustat ae → a).
                        glyph._rewriteStoredDrawingNameReferences(
                            replaceGlyphRef,
                            replaceGlyphMetricsKey
                        );
                    }
                }

                for (const station of this.stations || []) {
                    const currentKerning = station.kerning;
                    const nextKerning = remapFlatKerningPairKeys(
                        flattenKerningMap(currentKerning),
                        replaceName
                    );
                    if (!isDeepEqual(currentKerning, nextKerning)) {
                        station.kerning = nextKerning;
                    }

                    const currentRtlKerning = station.kerning_rtl;
                    const nextRtlKerning = remapFlatKerningPairKeys(
                        flattenKerningMap(currentRtlKerning),
                        replaceName
                    );
                    if (!isDeepEqual(currentRtlKerning, nextRtlKerning)) {
                        station.kerning_rtl = nextRtlKerning;
                    }
                }

                this._updateKerningGroups(
                    (groups) =>
                        groups &&
                        Object.fromEntries(
                            Object.entries(groups).map(([name, members]) => [
                                name,
                                members.map(replaceName)
                            ])
                        )
                );

                this._rewriteFeaturesCode(
                    replaceFeatureCode,
                    replaceFeatureCode
                );

                const glyphRenames = this._doc().glyphs.flatMap(
                    (glyphData: Unsafe) => {
                        const oldName = glyphData.name;
                        const newName = renames.get(oldName);
                        if (!newName) return [];
                        return [{ oldName, newName }];
                    }
                );
                if (isModelTrackChangesEnabled(this)) {
                    const renameBridge = getPatchSyncEngine();
                    if (
                        renameBridge &&
                        typeof renameBridge.renameGlyphs === 'function'
                    ) {
                        renameBridge.renameGlyphs(
                            glyphRenames,
                            'Rename glyphs'
                        );
                    } else {
                        markFontDirty();
                    }
                }
                for (const glyphData of this._doc().glyphs) {
                    const newName = renames.get(glyphData.name);
                    if (newName) {
                        glyphData.name = newName;
                    }
                }
                const rawGlyphOrder = (this._doc() as Unsafe).glyphOrder;
                if (Array.isArray(rawGlyphOrder)) {
                    for (let i = 0; i < rawGlyphOrder.length; i += 1) {
                        const newName = renames.get(rawGlyphOrder[i]);
                        if (newName) {
                            rawGlyphOrder[i] = newName;
                        }
                    }
                }
                this._glyphWrappers = null;
                this.invalidateGlyphNameIndex();
                this.invalidateReverseComponentIndex();
            },
            this
        );

        if (!isModelTrackChangesEnabled(this)) {
            return;
        }
        const applyUiContext = (): void => applyGlyphRenameUiContext(renames);
        const bridge = getPatchSyncEngine();
        if (bridge) {
            bridge.runAfterOutermostCommit(applyUiContext);
        } else {
            applyUiContext();
        }
    }

    private _updateKerningGroups(
        transform: (
            groups: Record<string, string[]> | undefined
        ) => Record<string, string[]> | undefined
    ): void {
        const nextFirst = transform(this.first_kern_groups);
        if (!kerningGroupsEqual(this.first_kern_groups, nextFirst)) {
            this.first_kern_groups = nextFirst;
        }
        const nextSecond = transform(this.second_kern_groups);
        if (!kerningGroupsEqual(this.second_kern_groups, nextSecond)) {
            this.second_kern_groups = nextSecond;
        }
    }

    private _rewriteFeaturesCode(
        rewriteClassCode: (code: string) => string,
        rewriteFeatureCode: (code: string) => string
    ): void {
        const rawFeatures = this._doc().features;
        if (!rawFeatures) {
            return;
        }
        let featuresChanged = false;
        for (const classData of Object.values(rawFeatures.classes || {})) {
            const codeData = classData as { code?: string };
            if (
                codeData.code &&
                rewriteClassCode(codeData.code) !== codeData.code
            ) {
                featuresChanged = true;
                break;
            }
        }
        if (!featuresChanged) {
            for (const [, featureData] of rawFeatures.features || []) {
                if (
                    featureData?.code &&
                    rewriteFeatureCode(featureData.code) !== featureData.code
                ) {
                    featuresChanged = true;
                    break;
                }
            }
        }
        if (!featuresChanged) {
            for (const prefixData of Object.values(
                rawFeatures.prefixes || {}
            )) {
                const codeData = prefixData as { code?: string };
                if (
                    codeData.code &&
                    rewriteFeatureCode(codeData.code) !== codeData.code
                ) {
                    featuresChanged = true;
                    break;
                }
            }
        }
        if (!featuresChanged) {
            return;
        }
        const oldFeatures = cloneForHistory(rawFeatures);
        const features = cloneForHistory(rawFeatures);
        for (const classData of Object.values(features.classes || {})) {
            const codeData = classData as { code?: string };
            if (codeData.code) {
                codeData.code = rewriteClassCode(codeData.code);
            }
        }
        for (const [, featureData] of features.features || []) {
            if (featureData?.code) {
                featureData.code = rewriteFeatureCode(featureData.code);
            }
        }
        for (const prefixData of Object.values(features.prefixes || {})) {
            const codeData = prefixData as { code?: string };
            if (codeData.code) {
                codeData.code = rewriteFeatureCode(codeData.code);
            }
        }
        this._doc().features = features;
        try {
            recordAndMarkDirty(this, 'features', oldFeatures, features);
        } catch (error) {
            this._doc().features = oldFeatures;
            throw error;
        }
    }

    /**
     * Resolve an editor glyph token to an authorable drawing view. A literal glyph
     * name resolves to its persisted Glyph; `base.feaVar.N` resolves to the
     * corresponding synthetic feature-variation family.
     */
    resolveGlyphView(name: string): Glyph | FeatureVariationGlyph | undefined {
        const literalGlyph = this.findGlyph(name);
        if (literalGlyph) {
            return literalGlyph;
        }

        const parsed = parseFeatureVariationGlyphName(name);
        if (!parsed) {
            return undefined;
        }

        return this.findGlyph(parsed.baseName)?.featureVariations[parsed.index];
    }

    /**
     * Find a glyph by codepoint
     * @example
     * glyph = font.findGlyphByCodepoint(0x0041)  # Find 'A'
     */
    findGlyphByCodepoint(codepoint: number): Glyph | undefined {
        const glyphsData: Unsafe[] | undefined = this._doc().glyphs;
        if (!Array.isArray(glyphsData)) {
            return undefined;
        }
        const docHandle = this._docHandle;
        const isRustBacked = docHandle > 0;
        const currentRev = isRustBacked
            ? getRustDocBackend().doc_revision(docHandle)
            : undefined;
        const entry = glyphCodepointIndexCache.get(this);
        if (
            isRustBacked &&
            entry &&
            entry.source === glyphsData &&
            entry.rev === currentRev
        ) {
            const cached = entry.index.get(codepoint);
            return cached !== undefined
                ? this._getGlyphWrapperAtIndex(cached)
                : undefined;
        }
        const indexIsCurrent =
            !!entry &&
            entry.source === glyphsData &&
            (!isRustBacked || entry.rev === currentRev);
        const cached = indexIsCurrent ? entry.index.get(codepoint) : undefined;
        if (
            cached !== undefined &&
            Array.isArray(glyphsData[cached]?.codepoints) &&
            glyphsData[cached].codepoints.includes(codepoint) &&
            !entry!.duplicates?.has(codepoint)
        ) {
            return this._getGlyphWrapperAtIndex(cached);
        }
        const rebuildCodepointIndex = (rev?: number): Map<number, number> => {
            const nextIndex = new Map<number, number>();
            let duplicates: Set<number> | null = null;
            for (let i = 0; i < glyphsData.length; i++) {
                const cps = glyphsData[i]?.codepoints;
                if (!Array.isArray(cps)) continue;
                for (let j = 0; j < cps.length; j++) {
                    const cp = cps[j];
                    if (typeof cp !== 'number') continue;
                    if (nextIndex.has(cp)) {
                        if (nextIndex.get(cp) !== i) {
                            (duplicates ??= new Set()).add(cp);
                        }
                        continue;
                    }
                    nextIndex.set(cp, i);
                }
            }
            glyphCodepointIndexCache.set(this, {
                source: glyphsData,
                index: nextIndex,
                duplicates,
                ...(rev !== undefined ? { rev } : {})
            });
            return nextIndex;
        };
        if (isRustBacked) {
            const nextIndex = rebuildCodepointIndex(currentRev);
            const found = nextIndex.get(codepoint);
            return found !== undefined
                ? this._getGlyphWrapperAtIndex(found)
                : undefined;
        }
        // Codepoints can be mutated in place on raw data without touching the
        // index, so a miss or duplicate is confirmed against the live array
        // and the index is rebuilt only when stale.
        const index = glyphsData.findIndex(
            (g: Unsafe) => g.codepoints && g.codepoints.includes(codepoint)
        );
        const isKnownDuplicate =
            indexIsCurrent && !!entry!.duplicates?.has(codepoint);
        const indexIsStale =
            !indexIsCurrent ||
            (!isKnownDuplicate && (cached !== undefined || index >= 0));
        if (indexIsStale) {
            rebuildCodepointIndex();
        }
        return index >= 0 ? this._getGlyphWrapperAtIndex(index) : undefined;
    }

    /**
     * Build or rebuild the reverse component index.
     * Maps componentGlyphName → Set of glyph names that reference it.
     */
    private _buildReverseComponentIndex(): Map<string, Set<string>> {
        const index = new Map<string, Set<string>>();
        const forward = new Map<string, Set<string>>();
        for (const glyphData of this._doc().glyphs) {
            if (!glyphData.layers) continue;
            const glyphName = glyphData.name;
            let fwdSet: Set<string> | undefined;
            for (const drawing of glyphData.layers) {
                if (
                    !drawing ||
                    !drawing.shapes ||
                    !Array.isArray(drawing.shapes)
                )
                    continue;
                for (const shape of drawing.shapes) {
                    if (!shape || typeof shape !== 'object') continue;
                    const ref =
                        shape.reference ??
                        shape.Component?.reference ??
                        undefined;
                    if (ref) {
                        let set = index.get(ref);
                        if (!set) {
                            set = new Set();
                            index.set(ref, set);
                        }
                        set.add(glyphName);
                        if (!fwdSet) {
                            fwdSet = new Set();
                            forward.set(glyphName, fwdSet);
                        }
                        fwdSet.add(ref);
                    }
                }
            }
        }
        this._forwardComponentIndex = forward;
        return index;
    }

    private _ensureReverseComponentIndex(): Map<string, Set<string>> {
        if (!this._reverseComponentIndex) {
            this._reverseComponentIndex = this._buildReverseComponentIndex();
        }
        return this._reverseComponentIndex;
    }

    invalidateReverseComponentIndex(): void {
        this._topologyVersion += 1;
        this._reverseComponentIndex = null;
        this._forwardComponentIndex = null;
        this._glyphNamesByLengthDesc = null;
        this._glyphNameSet = null;
        this._metricsKeyDependencyEntries = null;
        this._metricsKeyDependencyLookup = null;
    }

    /**
     * Carry pure glyph-topology caches (`_reverseComponentIndex`,
     * `_forwardComponentIndex`, `_glyphNamesByLengthDesc`, `_glyphNameSet`)
     * from a previous `Font` wrapper backed by the same `RustDocStore` handle
     * when the sync did not touch glyph membership, names, or component shapes.
     * `_metricsKeyDependencyEntries` is left null so metrics-key edits rebuild
     * it lazily on demand.
     */
    carryPureTopologyCachesFrom(prev: Font): void {
        if (!prev || prev === this || prev._docHandle !== this._docHandle) {
            return;
        }
        if (prev._reverseComponentIndex && prev._forwardComponentIndex) {
            this._reverseComponentIndex = prev._reverseComponentIndex;
            this._forwardComponentIndex = prev._forwardComponentIndex;
        }
        if (prev._glyphNamesByLengthDesc) {
            this._glyphNamesByLengthDesc = prev._glyphNamesByLengthDesc;
        }
        if (prev._glyphNameSet) {
            this._glyphNameSet = prev._glyphNameSet;
        }
    }

    /**
     * Incrementally update cached component & metrics-key dependency graphs
     * for a small set of modified glyphs without re-scanning the entire font.
     */
    invalidateReverseComponentIndexForGlyphs(
        glyphNames: readonly string[]
    ): void {
        if (glyphNames.length === 0) {
            return;
        }
        this._topologyVersion += 1;
        if (glyphNames.length > 32) {
            this.invalidateReverseComponentIndex();
            return;
        }
        for (const glyphName of glyphNames) {
            const glyph = this.findGlyph(glyphName);
            if (
                !glyph ||
                (this._glyphNameSet && !this._glyphNameSet.has(glyphName))
            ) {
                this.invalidateReverseComponentIndex();
                return;
            }
            if (this._reverseComponentIndex && this._forwardComponentIndex) {
                const prevRefs = this._forwardComponentIndex.get(glyphName);
                if (prevRefs) {
                    for (const ref of prevRefs) {
                        const revSet = this._reverseComponentIndex.get(ref);
                        if (revSet) {
                            revSet.delete(glyphName);
                            if (revSet.size === 0) {
                                this._reverseComponentIndex.delete(ref);
                            }
                        }
                    }
                    this._forwardComponentIndex.delete(glyphName);
                }
                const layers = (glyph as Unsafe).data?.layers;
                if (Array.isArray(layers)) {
                    let nextRefs: Set<string> | undefined;
                    for (const drawing of layers) {
                        if (!drawing || !Array.isArray(drawing.shapes))
                            continue;
                        for (const shape of drawing.shapes as Unsafe[]) {
                            if (!shape || typeof shape !== 'object') continue;
                            const ref =
                                shape.reference ??
                                shape.Component?.reference ??
                                undefined;
                            if (typeof ref === 'string' && ref.length > 0) {
                                let revSet =
                                    this._reverseComponentIndex.get(ref);
                                if (!revSet) {
                                    revSet = new Set();
                                    this._reverseComponentIndex.set(
                                        ref,
                                        revSet
                                    );
                                }
                                revSet.add(glyphName);
                                if (!nextRefs) {
                                    nextRefs = new Set();
                                    this._forwardComponentIndex.set(
                                        glyphName,
                                        nextRefs
                                    );
                                }
                                nextRefs.add(ref);
                            }
                        }
                    }
                }
            }
            if (this._metricsKeyDependencyEntries !== null) {
                const kept = this._metricsKeyDependencyEntries.filter(
                    (entry) => entry.glyphName !== glyphName
                );
                this._collectMetricsKeyEntriesForGlyph(glyph, kept);
                this._metricsKeyDependencyEntries = kept;
                this._metricsKeyDependencyLookup = null;
            }
        }
    }

    /**
     * Drop only the metrics-key dependency cache. Call when a metrics key is
     * added, changed, or removed without the glyph set changing.
     */
    invalidateMetricsKeyDependencyEntries(): void {
        this._topologyVersion += 1;
        this._metricsKeyDependencyEntries = null;
        this._metricsKeyDependencyLookup = null;
    }

    /**
     * Returns glyph names sorted by length descending, cached. Used by metrics-key
     * parsing for longest-prefix matching. Cache is invalidated when glyphs are
     * added/removed/renamed (see `invalidateReverseComponentIndex`).
     */
    getGlyphNamesByLengthDesc(): string[] {
        if (!this._glyphNamesByLengthDesc) {
            const names: string[] = [];
            for (const g of this._doc().glyphs) {
                if (g && g.name) names.push(g.name);
            }
            names.sort((a, b) => b.length - a.length);
            this._glyphNamesByLengthDesc = names;
        }
        return this._glyphNamesByLengthDesc;
    }

    /** @internal O(1)-lookup glyph name set for metrics-key prefix matching. */
    _getGlyphNameSet(): ReadonlySet<string> {
        if (!this._glyphNameSet) {
            const names = new Set<string>();
            for (const g of this._doc().glyphs) {
                if (g && g.name) names.add(g.name);
            }
            this._glyphNameSet = names;
        }
        return this._glyphNameSet;
    }

    findDirectGlyphsUsingComponent(componentGlyphName: string): string[] {
        const index = this._ensureReverseComponentIndex();
        const set = index.get(componentGlyphName);
        return set ? Array.from(set) : [];
    }

    collectComponentDependentGlyphs(
        componentGlyphNames: Iterable<string>,
        options?: {
            includeSourceGlyphNames?: boolean;
            retainGlyphNames?: Set<string>;
        }
    ): Set<string> {
        const sourceGlyphNames = Array.from(componentGlyphNames).filter(
            (glyphName): glyphName is string =>
                typeof glyphName === 'string' && glyphName.length > 0
        );
        const dependentGlyphNames = new Set<string>();

        if (options?.includeSourceGlyphNames) {
            for (const glyphName of sourceGlyphNames) {
                dependentGlyphNames.add(glyphName);
            }
        }

        if (sourceGlyphNames.length === 0) {
            return dependentGlyphNames;
        }

        const retainGlyphNames = options?.retainGlyphNames;
        if (retainGlyphNames && retainGlyphNames.size > 0) {
            const retainMemo = new Map<string, boolean>();
            const visitingGlyphNames = new Set<string>();

            const reachesRetainedGlyph = (glyphName: string): boolean => {
                if (retainMemo.has(glyphName)) {
                    return retainMemo.get(glyphName)!;
                }
                if (visitingGlyphNames.has(glyphName)) {
                    return false;
                }

                visitingGlyphNames.add(glyphName);

                let shouldRetain = retainGlyphNames.has(glyphName);
                for (const dependentGlyphName of this.findDirectGlyphsUsingComponent(
                    glyphName
                )) {
                    if (reachesRetainedGlyph(dependentGlyphName)) {
                        dependentGlyphNames.add(dependentGlyphName);
                        shouldRetain = true;
                    }
                }

                visitingGlyphNames.delete(glyphName);
                retainMemo.set(glyphName, shouldRetain);
                return shouldRetain;
            };

            for (const glyphName of sourceGlyphNames) {
                for (const dependentGlyphName of this.findDirectGlyphsUsingComponent(
                    glyphName
                )) {
                    if (reachesRetainedGlyph(dependentGlyphName)) {
                        dependentGlyphNames.add(dependentGlyphName);
                    }
                }
            }

            return dependentGlyphNames;
        }

        const queue = [...sourceGlyphNames];
        const visitedGlyphNames = new Set<string>(sourceGlyphNames);

        while (queue.length > 0) {
            const glyphName = queue.shift() as string;
            for (const dependentGlyphName of this.findDirectGlyphsUsingComponent(
                glyphName
            )) {
                if (visitedGlyphNames.has(dependentGlyphName)) {
                    continue;
                }

                visitedGlyphNames.add(dependentGlyphName);
                dependentGlyphNames.add(dependentGlyphName);
                queue.push(dependentGlyphName);
            }
        }

        return dependentGlyphNames;
    }

    /**
     * Invalidate automatic composition layout caches for all drawings
     * of the specified glyphs. Call before recomputing compositions
     * so that stale cached layouts from a previous frame are not reused.
     */
    invalidateLayoutCachesForGlyphs(glyphNames: Iterable<string>): void {
        for (const glyphName of glyphNames) {
            const glyph = this.findGlyph(glyphName);
            const rawLayers = glyph?.toJSON()?.layers;
            if (!Array.isArray(rawLayers)) continue;
            for (const rawLayer of rawLayers) {
                if (rawLayer && typeof rawLayer === 'object') {
                    drawingLayoutCache.delete(rawLayer as object);
                }
            }
        }
    }

    /**
     * Find all glyphs that reference a given glyph as a component
     * This recursively finds glyphs at each nesting level
     * @param componentGlyphName - Name of the component glyph to search for
     * @returns Array of glyph names that contain this component
     * @example
     * glyphs = font.findGlyphsUsingComponent("o")
     * # Returns ["ö", "õ", "ø", ...] if they use "o" as a component
     */
    findGlyphsUsingComponent(componentGlyphName: string): string[] {
        return Array.from(
            this.collectComponentDependentGlyphs([componentGlyphName])
        );
    }

    /**
     * Duplicate a glyph with a new name, inserted immediately after the source.
     * The duplicate does not keep Unicode codepoints.
     * @example
     * new_glyph = font.duplicateGlyph(glyph, "A.alt")
     */
    private _collectExistingDrawingIds(): Set<string> {
        const allExistingDrawingIds = new Set<string>();
        const glyphsData: Unsafe[] = this._doc().glyphs || [];
        for (let i = 0; i < glyphsData.length; i += 1) {
            const layers = glyphsData[i]?.layers;
            if (!Array.isArray(layers)) {
                continue;
            }
            for (let j = 0; j < layers.length; j += 1) {
                const drawingId = layers[j]?.id;
                if (typeof drawingId === 'string' && drawingId) {
                    allExistingDrawingIds.add(drawingId);
                }
            }
        }
        return allExistingDrawingIds;
    }

    duplicateGlyph(
        glyph: Glyph,
        newName: string,
        existingDrawingIds?: Set<string>
    ): Glyph {
        assertModelMutationAllowed();
        assertCanAddGlyphs(1);
        // Check if glyph with newName already exists (resident or unhydrated)
        if (this._hasKnownGlyphName(newName)) {
            throw new Error(`Glyph “${newName}” already exists in the font`);
        }

        // Get the source glyph data - access through the internal _data array
        const sourceGlyphIndex = this.findGlyphIndex(glyph.name);
        if (sourceGlyphIndex < 0) {
            throw new Error(`Source glyph "${glyph.name}" not found in font`);
        }

        // Deep clone the glyph data
        const clonedData = cloneJsonValue(this._doc().glyphs[sourceGlyphIndex]);

        // Set the new name; duplicates are unencoded.
        clonedData.name = newName;
        delete clonedData.codepoints;
        clonedData.id = generateStableId();

        // Generate new unique IDs for all drawings and remap background_layer_id
        if (Array.isArray(clonedData.layers)) {
            const allExistingDrawingIds =
                existingDrawingIds ?? this._collectExistingDrawingIds();
            const remappedDrawingIds = new Map<string, string>();

            for (const drawing of clonedData.layers) {
                if (drawing?.id) {
                    const oldId = String(drawing.id);
                    let newId: string;
                    do {
                        newId = crypto.randomUUID();
                    } while (allExistingDrawingIds.has(newId));
                    drawing.id = newId;
                    allExistingDrawingIds.add(newId);
                    remappedDrawingIds.set(oldId, newId);
                }
            }

            if (remappedDrawingIds.size > 0) {
                for (const drawing of clonedData.layers) {
                    const bgId = drawing?.background_layer_id;
                    if (
                        typeof bgId === 'string' &&
                        remappedDrawingIds.has(bgId)
                    ) {
                        drawing.background_layer_id =
                            remappedDrawingIds.get(bgId);
                    }
                }
            }
        }

        // Insert the clone directly after the source glyph
        assertModelMutationAllowed();
        const insertIndex = sourceGlyphIndex + 1;
        this._doc().glyphs.splice(insertIndex, 0, clonedData);
        this._glyphWrappers = null; // Invalidate cache
        this.invalidateGlyphNameIndex();
        this.invalidateReverseComponentIndex();
        try {
            recordAddAndMarkDirty(['glyphs', newName], clonedData, this);
        } catch (error) {
            this._doc().glyphs.splice(insertIndex, 1);
            this._glyphWrappers = null;
            this.invalidateGlyphNameIndex();
            this.invalidateReverseComponentIndex();
            throw error;
        }
        notifyCatalogGlyphCount();

        // Return the newly created glyph
        return new Glyph(this._doc().glyphs, insertIndex, this);
    }

    /**
     * Next free glyph name using Glyphs-style .001 / .002 suffixes.
     * `a` → `a`; if taken → `a.001`, then `a.002`, …
     */
    allocateUniqueGlyphName(baseName: string): string {
        const name = String(baseName || '').trim();
        if (!name) {
            throw new Error('Glyph name must be non-empty');
        }
        const knownNames = this._allKnownGlyphNames();
        if (!knownNames.has(name)) {
            return name;
        }
        let index = 1;
        while (index < 10000) {
            const candidate = `${name}.${String(index).padStart(3, '0')}`;
            if (!knownNames.has(candidate)) {
                return candidate;
            }
            index += 1;
        }
        throw new Error(`Could not allocate a unique name for “${name}”`);
    }

    /**
     * Duplicate each named glyph under a unique .001-style name.
     * Each clone is inserted directly after its source, loses codepoints,
     * regenerates drawing IDs, and keeps station references.
     */
    duplicateGlyphs(names: Iterable<string>): Glyph[] {
        const uniqueNames = [
            ...new Set(
                [...names].filter(
                    (name) => typeof name === 'string' && name.length > 0
                )
            )
        ];
        // Process in font order so multi-select inserts stay next to sources.
        uniqueNames.sort(
            (a, b) => this.findGlyphIndex(a) - this.findGlyphIndex(b)
        );
        const toDuplicate = uniqueNames.filter((name) => this.findGlyph(name));
        assertCanAddGlyphs(toDuplicate.length);
        return withBridgeTransaction(
            'Duplicate glyphs',
            'model-edit',
            null,
            () => {
                const existingDrawingIds = this._collectExistingDrawingIds();
                const created: Glyph[] = [];
                for (const name of toDuplicate) {
                    const glyph = this.findGlyph(name);
                    if (!glyph) {
                        continue;
                    }
                    const newName = this.allocateUniqueGlyphName(name);
                    created.push(
                        this.duplicateGlyph(glyph, newName, existingDrawingIds)
                    );
                }
                return created;
            },
            this
        );
    }

    /**
     * Find an axis by ID
     */
    findAxis(id: string): Axis | undefined {
        const axes = this.axes;
        if (!axes) return undefined;
        const index = this._doc().axes.findIndex((a: Unsafe) => a.id === id);
        return index >= 0 ? axes[index] : undefined;
    }

    /**
     * Find an axis by tag
     * @example
     * weight_axis = font.findAxisByTag("wght")
     */
    findAxisByTag(tag: string): Axis | undefined {
        const axes = this.axes;
        if (!axes) return undefined;
        const index = this._doc().axes.findIndex((a: Unsafe) => a.tag === tag);
        return index >= 0 ? axes[index] : undefined;
    }

    /**
     * Find a station by ID
     */
    findStation(id: string): Station | undefined {
        const stations = this.stations;
        if (!stations) return undefined;
        const index = this._doc().masters.findIndex((m: Unsafe) => m.id === id);
        return index >= 0 ? stations[index] : undefined;
    }

    /**
     * Whether stations may be added, removed, or reinterpolated now. Cloud
     * fonts refuse while some glyphs are not downloaded.
     */
    getStationTopologyGate(): StationTopologyGate {
        return stationTopologyGateForFont(this);
    }

    private createModelRecordId(prefix: string): string {
        if (
            typeof crypto !== 'undefined' &&
            typeof crypto.randomUUID === 'function'
        ) {
            return crypto.randomUUID();
        }

        return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
    }

    private clonePlainValue<T>(value: T): T {
        return cloneJsonValue(value);
    }

    private getAddStationInterpolationLocations(
        targetLocation: DesignspaceLocation | undefined
    ): AddStationInterpolationLocation[] {
        const locations: AddStationInterpolationLocation[] = [];

        if (!targetLocation || Object.keys(targetLocation).length === 0) {
            return locations;
        }

        // Station locations are designspace. Pass them through directly — do not
        // round-trip via userspace (that path previously risked feeding the
        // extrapolated userspace endpoint back as a design coordinate).
        const designLocation = this.clonePlainValue(targetLocation);

        for (const glyph of this.glyphs) {
            locations.push({
                glyphName: glyph.name,
                designLocation
            });
        }

        return locations;
    }

    private getNextStationLocation(): Record<string, number> | undefined {
        const axes = this.axes || [];
        if (axes.length === 0) {
            return undefined;
        }

        const existingByAxis: Record<string, Set<number>> = {};
        for (const station of this.stations || []) {
            const location = station.location || {};
            for (const axis of axes) {
                const tag = axis.tag;
                if (tag === undefined) {
                    continue;
                }

                if (!existingByAxis[tag]) {
                    existingByAxis[tag] = new Set<number>();
                }

                const axisDefault = axis.default as number | undefined;
                const value =
                    typeof location[tag] === 'number'
                        ? (location[tag] as number)
                        : (axisDefault ?? 0);
                existingByAxis[tag].add(value);
            }
        }

        const entries: [string, number][] = [];
        for (const axis of axes) {
            const tag = axis.tag;
            if (tag === undefined) {
                continue;
            }

            const taken = existingByAxis[tag] ?? new Set<number>();
            const map = Array.isArray(axis.map) ? axis.map : [];
            const designValues = map
                .map((entry) => Number(entry?.[1]))
                .filter((value) => Number.isFinite(value));
            const axisMaxDesign =
                designValues.length > 0
                    ? Math.max(...designValues)
                    : (axis.max as number | undefined);
            const axisMinDesign =
                designValues.length > 0
                    ? Math.min(...designValues)
                    : (axis.min as number | undefined);
            const axisDefault = axis.default as number | undefined;

            let chosen = axisDefault ?? 0;
            if (axisMaxDesign !== undefined && !taken.has(axisMaxDesign)) {
                chosen = axisMaxDesign;
            } else if (
                axisMinDesign !== undefined &&
                !taken.has(axisMinDesign)
            ) {
                chosen = axisMinDesign;
            }

            entries.push([tag, chosen]);
        }

        return entries.length > 0 ? Object.fromEntries(entries) : undefined;
    }

    private buildDefaultStationRecord(
        options?: AddStationOptions
    ): Babelfont.Master {
        const nextIndex = (this.stations?.length ?? 0) + 1;
        const templateStation = options?.metricTemplateStationId
            ? this.findStation(options.metricTemplateStationId)
            : undefined;
        const metricTemplate =
            templateStation?.metrics ||
            this.stations?.[this.stations.length - 1]?.metrics ||
            this.stations?.[0]?.metrics ||
            {};
        const metrics = Object.fromEntries(
            Object.entries(metricTemplate).map(([key, value]) => [
                key,
                typeof value === 'number' ? value : 0
            ])
        );

        return {
            id: this.createModelRecordId('master'),
            name: { dflt: `Station ${nextIndex}` },
            location: options?.location
                ? this.clonePlainValue(options.location)
                : this.getNextStationLocation(),
            metrics,
            kerning: {} as Unsafe,
            kerning_rtl: {}
        };
    }

    private setLocalStationsList(nextStations: Babelfont.Master[]): void {
        assertModelMutationAllowed();
        this._doc().masters = nextStations;
        this._stationWrappers = null;
    }

    /**
     * Free drawings at exactly the new station's location, as overrides that
     * give the station's new drawing their outline.
     */
    private collectFreeDrawingsAtNewStation(
        station: Babelfont.Master,
        metadata: InterpolationRustBatchMetadata
    ): Array<{
        glyphName: string;
        layerId: string;
        layer: Babelfont.Layer;
        freeDrawingId: string;
    }> {
        const stationId = station.id;
        if (!stationId || !Array.isArray(metadata.layerOperations)) {
            return [];
        }
        const axes: Babelfont.Axis[] = this._doc().axes ?? [];
        const valueAt = (
            location: Record<string, number> | undefined,
            axis: Babelfont.Axis
        ): number | undefined =>
            location?.[axis.tag as string] ??
            (axis.default as number | undefined);
        const sameLocation = (location: Record<string, number> | undefined) =>
            !!location &&
            axes.every(
                (axis) =>
                    valueAt(location, axis) ===
                    valueAt(
                        station.location as Record<string, number> | undefined,
                        axis
                    )
            );
        const found: Array<{
            glyphName: string;
            layerId: string;
            layer: Babelfont.Layer;
            freeDrawingId: string;
        }> = [];
        const glyphByName = new Map<string, Babelfont.Glyph>();
        for (const glyph of this._doc().glyphs ?? []) {
            if (
                typeof glyph?.name === 'string' &&
                !glyphByName.has(glyph.name)
            ) {
                glyphByName.set(glyph.name, glyph);
            }
        }
        for (const operation of metadata.layerOperations) {
            const added = operation.newValue as Babelfont.Layer | undefined;
            const addedStation = added?.master as
                { type?: string; master?: string } | undefined;
            // The station's own drawing, not one of its variation drawings.
            if (
                !added ||
                addedStation?.type !== 'DefaultForMaster' ||
                addedStation.master !== stationId
            ) {
                continue;
            }
            const free = (
                glyphByName.get(operation.glyphName)?.layers ?? []
            ).find(
                (layer: Babelfont.Layer) =>
                    !layer.is_background &&
                    (layer.master as Unsafe)?.type !== 'DefaultForMaster' &&
                    !isFeatureVariationLayer(layer) &&
                    sameLocation(
                        layer.location as Record<string, number> | undefined
                    )
            );
            if (!free?.id) {
                continue;
            }
            const layer = this.clonePlainValue(free) as Babelfont.Layer;
            layer.id = added.id ?? operation.layerId;
            layer.master = this.clonePlainValue(added.master);
            markFormerFreeDrawing(
                layer,
                free,
                `adding station “${stationId}” to glyph “${operation.glyphName}”`
            );
            delete layer.location;
            found.push({
                glyphName: operation.glyphName,
                layerId: operation.layerId,
                layer,
                freeDrawingId: free.id
            });
        }
        return found;
    }

    /**
     * Drawings at the removed stations that were free drawings before their
     * station was added, each as the free drawing it goes back to. With
     * `metadata`, each must be one the removal batch removes.
     */
    private collectFormerFreeDrawingsAtStations(
        stationIds: string[],
        metadata?: InterpolationRustBatchMetadata
    ): Array<{
        glyphName: string;
        layerId: string;
        layer: Babelfont.Layer;
    }> {
        const found: Array<{
            glyphName: string;
            layerId: string;
            layer: Babelfont.Layer;
        }> = [];
        const stationIdSet = new Set(stationIds);
        const operationByKey = metadata
            ? new Map<
                  string,
                  InterpolationRustBatchMetadata['layerOperations'][number]
              >()
            : null;
        if (metadata && operationByKey) {
            for (const candidate of metadata.layerOperations) {
                const key = `${candidate.glyphName}::${candidate.layerId}`;
                if (!operationByKey.has(key)) {
                    operationByKey.set(key, candidate);
                }
            }
        }
        for (const glyph of this._doc().glyphs ?? []) {
            const glyphName = glyph.name as string;
            for (const drawing of glyph.layers ?? []) {
                const drawingStation = drawing.master as
                    { master?: string } | undefined;
                if (
                    drawing.is_background ||
                    typeof drawingStation?.master !== 'string' ||
                    !stationIdSet.has(drawingStation.master)
                ) {
                    continue;
                }
                const context = `removing station “${drawingStation.master}” from glyph “${glyphName}”`;
                const restored = freeDrawingFromFormerFreeDrawing(
                    drawing,
                    context
                );
                if (!restored) {
                    continue;
                }
                if (typeof drawing.id !== 'string' || !drawing.id.length) {
                    throw new RestingDrawingWriteError(
                        'drawing id is not a non-empty string',
                        context
                    );
                }
                if (operationByKey) {
                    const operation = operationByKey.get(
                        `${glyphName}::${drawing.id}`
                    );
                    if (
                        operation &&
                        operation.newValue !== undefined &&
                        operation.newValue !== null
                    ) {
                        // The batch already wrote this drawing itself.
                        continue;
                    }
                    if (!operation) {
                        throw new Error(
                            `Removing station “${drawingStation.master}” left drawing “${drawing.id}” of glyph “${glyphName}” in place, so it can’t become a free drawing again.`
                        );
                    }
                }
                found.push({ glyphName, layerId: drawing.id, layer: restored });
            }
        }
        return found;
    }

    private collectAutomaticNewDrawingOverrides(
        metadata: InterpolationRustBatchMetadata
    ): Array<{
        glyphName: string;
        layerId: string;
        layer: Babelfont.Layer;
    }> {
        if (
            !metadata.mastersOperation?.newValue ||
            !Array.isArray(metadata.layerOperations) ||
            metadata.layerOperations.length === 0
        ) {
            return [];
        }

        return withSuppressedModelRecording(() => {
            const overlayData = this.clonePlainValue(
                this._doc()
            ) as Babelfont.Font;
            overlayData.masters = this.clonePlainValue(
                metadata.mastersOperation!.newValue
            ) as Babelfont.Master[];

            const overlayGlyphsByName = new Map<string, Babelfont.Glyph>();
            for (const glyph of overlayData.glyphs ?? []) {
                if (glyph?.name) {
                    overlayGlyphsByName.set(glyph.name, glyph);
                }
            }

            for (const operation of metadata.layerOperations) {
                if (
                    operation.newValue === undefined ||
                    operation.newValue === null
                ) {
                    continue;
                }
                const glyphData = overlayGlyphsByName.get(operation.glyphName);
                if (!glyphData) {
                    continue;
                }
                if (!Array.isArray(glyphData.layers)) {
                    glyphData.layers = [];
                }
                const nextDrawing = this.clonePlainValue(
                    operation.newValue
                ) as Babelfont.Layer;
                const existingIndex = glyphData.layers.findIndex(
                    (drawing) => drawing.id === operation.layerId
                );
                if (existingIndex >= 0) {
                    glyphData.layers[existingIndex] = nextDrawing;
                } else {
                    glyphData.layers.push(nextDrawing);
                }
            }

            const overlay = Font.fromData(overlayData);
            type AutoTarget = {
                glyphName: string;
                drawingId: string;
                drawing: Drawing;
                componentRefs: string[];
            };
            const autoTargets: AutoTarget[] = [];
            for (const operation of metadata.layerOperations) {
                const drawing = overlay
                    .findGlyph(operation.glyphName)
                    ?.findDrawingById(operation.layerId);
                if (!drawing?.isAutomaticAlignedDrawing()) {
                    continue;
                }
                autoTargets.push({
                    glyphName: operation.glyphName,
                    drawingId: operation.layerId,
                    drawing: drawing,
                    componentRefs: drawing.components
                        .map((component) => component.reference)
                        .filter(
                            (reference): reference is string =>
                                typeof reference === 'string' &&
                                reference.length > 0
                        )
                });
            }
            if (!autoTargets.length) {
                return [];
            }

            const autoGlyphNames = new Set(
                autoTargets.map((target) => target.glyphName)
            );
            const remaining = new Map<string, AutoTarget[]>();
            for (const target of autoTargets) {
                const list = remaining.get(target.glyphName);
                if (list) {
                    list.push(target);
                } else {
                    remaining.set(target.glyphName, [target]);
                }
            }
            const ordered: AutoTarget[] = [];
            while (remaining.size > 0) {
                let progressed = false;
                for (const [glyphName, targets] of [...remaining]) {
                    const blocked = targets.some((target) =>
                        target.componentRefs.some(
                            (reference) =>
                                reference !== glyphName &&
                                autoGlyphNames.has(reference) &&
                                remaining.has(reference)
                        )
                    );
                    if (blocked) {
                        continue;
                    }
                    ordered.push(...targets);
                    remaining.delete(glyphName);
                    progressed = true;
                }
                if (!progressed) {
                    for (const targets of remaining.values()) {
                        ordered.push(...targets);
                    }
                    break;
                }
            }

            const sourceDataCache = new WeakMap<
                object,
                AutomaticCompositionSourceData
            >();
            const overrides: Array<{
                glyphName: string;
                layerId: string;
                layer: Babelfont.Layer;
            }> = [];
            for (const target of ordered) {
                const changed =
                    target.drawing.rebuildAutomaticComposition(sourceDataCache);
                if (!changed) {
                    continue;
                }
                overrides.push({
                    glyphName: target.glyphName,
                    layerId: target.drawingId,
                    layer: cloneJsonValue(
                        target.drawing.toJSON()
                    ) as Babelfont.Layer
                });
            }
            return overrides;
        });
    }

    private async prepareStationTopologyMutation(
        actionLabel: string
    ): Promise<boolean> {
        assertModelMutationAllowed();
        const wasCurrentWindowFont = getCurrentWindowFontModel() === this;
        const bridgeAtStart = getWorkerUpdateBridge();
        if (wasCurrentWindowFont) {
            bridgeAtStart?.assertLocalWriteAllowed?.(actionLabel);
        }
        if (typeof window !== 'undefined') {
            await (window as Unsafe).fontManager?.hydrateAllLocalGlyphs?.();
        }
        if (
            wasCurrentWindowFont &&
            (getCurrentWindowFontModel() !== this ||
                getWorkerUpdateBridge() !== bridgeAtStart)
        ) {
            return false;
        }
        assertModelMutationAllowed();
        if (wasCurrentWindowFont) {
            bridgeAtStart?.assertLocalWriteAllowed?.(actionLabel);
        }
        assertStationTopologyChangeAllowed(this);
        return true;
    }

    async addStation(
        station?: Babelfont.Master,
        options?: AddStationOptions
    ): Promise<Station | null> {
        if (
            !(await this.prepareStationTopologyMutation('edit “Add station”'))
        ) {
            return null;
        }
        const clonedStation = this.clonePlainValue(
            station ?? this.buildDefaultStationRecord(options)
        );
        const previousAxes = this.clonePlainValue(this._doc().axes ?? []);
        const axisExtension = extendAxesForDesignspaceLocation(
            previousAxes,
            clonedStation.location
        );
        if (axisExtension.changed) {
            this._doc().axes = axisExtension.axes;
        }
        const bridge = getWorkerUpdateBridge();

        if (
            getCurrentWindowFontModel() === this &&
            bridge?.applyLocalGeneratedYjsUpdate
        ) {
            // Until the worker's packet is applied, the extended axes above
            // are this window's alone: a refused batch puts them back.
            let applied = false;
            const extendedAxesJson = axisExtension.changed
                ? JSON.stringify(axisExtension.axes)
                : '';
            const restoreExtendedAxes = () => {
                if (
                    axisExtension.changed &&
                    JSON.stringify(this._doc().axes) === extendedAxesJson
                ) {
                    this._doc().axes = previousAxes;
                }
            };
            let freeDrawings: ReturnType<
                Font['collectFreeDrawingsAtNewStation']
            > = [];
            const outcome = await this.runStationTopologyWorkerBatch({
                actionDescription: 'add the station',
                bridge,
                buildBatch: () =>
                    window.fontManager.buildWorkerAddStationWithInterpolatedDrawingsBatch(
                        clonedStation,
                        this.getAddStationInterpolationLocations(
                            clonedStation.location
                        ),
                        // Always send the axes snapshot used for
                        // interpolation. Even when min/max/map did not
                        // change, the worker FONT_CACHE can lag (e.g.
                        // prior structural sync quarantine); omitting axes
                        // then extrapolates with a stale avar map and
                        // produces frankenstein drawings.
                        this._doc().axes ?? []
                    ),
                onBeforeRefine: (metadata) => {
                    if (axisExtension.changed && !metadata.axesOperation) {
                        metadata.axesOperation = {
                            oldValue: previousAxes,
                            newValue: axisExtension.axes
                        };
                    }
                },
                // A free drawing already at the new station's location becomes
                // that station's drawing; an interpolated one beside it would
                // put two drawings at one location, which no compile accepts.
                collectOverrides: (metadata) => {
                    freeDrawings = this.collectFreeDrawingsAtNewStation(
                        clonedStation,
                        metadata
                    );
                    return [
                        ...this.collectAutomaticNewDrawingOverrides(metadata),
                        ...freeDrawings.map(
                            ({ freeDrawingId: _, ...override }) => override
                        )
                    ];
                },
                onAbort: restoreExtendedAxes,
                onNoEdits: () => {
                    if (axisExtension.changed) {
                        this._doc().axes = previousAxes;
                    }
                },
                onError: () => {
                    if (!applied) {
                        restoreExtendedAxes();
                    }
                },
                onApply: ({ finalUpdate, documentUpdates, metadata }) => {
                    // Remove promoted free drawings inside the same atomic update
                    // and Font-scoped history item as the station addition so a
                    // single Undo restores the free drawing alongside removing the
                    // station instead of splitting across Canvas and Font stacks.
                    const freeDrawingRemoveOperations: TransactionBufferedOperation[] =
                        [];
                    if (freeDrawings.length > 0) {
                        const glyphByName = new Map<string, Unsafe>();
                        for (const candidate of this._doc().glyphs ?? []) {
                            if (
                                typeof candidate?.name === 'string' &&
                                !glyphByName.has(candidate.name)
                            ) {
                                glyphByName.set(candidate.name, candidate);
                            }
                        }
                        for (const {
                            glyphName,
                            freeDrawingId
                        } of freeDrawings) {
                            const glyphData = glyphByName.get(glyphName);
                            const removedDrawing = glyphData?.layers?.find(
                                (candidate: Unsafe) =>
                                    candidate?.id === freeDrawingId
                            );
                            if (!removedDrawing) {
                                continue;
                            }
                            freeDrawingRemoveOperations.push({
                                op: 'remove',
                                path: [
                                    'glyphs',
                                    glyphName,
                                    'layers',
                                    freeDrawingId
                                ],
                                oldValue: cloneForHistory(removedDrawing),
                                newValue: undefined,
                                compileChangeSource: 'station-topology',
                                compileEditType: 'station-topology'
                            });
                        }
                    }

                    applied = true;
                    applyWorkerGeneratedYjsUpdate(
                        bridge,
                        finalUpdate,
                        buildInterpolationRustBatchOperations(metadata).map(
                            (operation) => ({
                                ...operation,
                                compileChangeSource: 'station-topology',
                                compileEditType: 'station-topology'
                            })
                        ),
                        'Add station',
                        documentUpdates?.length ? documentUpdates : undefined,
                        freeDrawingRemoveOperations.length
                            ? freeDrawingRemoveOperations
                            : undefined
                    );
                    if (freeDrawingRemoveOperations.length) {
                        withSuppressedModelRecording(() => {
                            for (const {
                                glyphName,
                                freeDrawingId
                            } of freeDrawings) {
                                this.findGlyph(glyphName)?.removeDrawingById(
                                    freeDrawingId
                                );
                            }
                        });
                    }
                }
            });
            if (outcome === 'aborted') {
                return null;
            }
            return this.findStation(clonedStation.id || '') || null;
        }

        const nextStations = [
            ...this._doc().masters.map((existing: Babelfont.Master) =>
                this.clonePlainValue(existing)
            ),
            clonedStation
        ];
        this.setLocalStationsList(nextStations);

        const stationId = clonedStation.id;
        if (stationId) {
            for (const glyph of this.glyphs) {
                const sourceDrawing =
                    glyph.drawings?.[glyph.drawings.length - 1];
                // A glyph without drawings starts the new station at 500
                // units; an existing drawing must have its own width.
                const sourceWidth = sourceDrawing ? sourceDrawing.width : 500;
                assertFiniteDrawingMetric('width', sourceWidth);
                glyph.addDrawing(
                    sourceWidth,
                    {
                        type: 'DefaultForMaster',
                        master: stationId
                    },
                    stationId
                );
            }
        }

        const currentFont =
            typeof window !== 'undefined'
                ? (window as Unsafe).fontManager?.currentFont
                : null;
        currentFont?.markDirty?.('font-info-stations-list');

        return this.findStation(clonedStation.id || '') || null;
    }

    /**
     * Adds an axis and copies existing stations along it as one undo step.
     * The worker writes the core document once and each glyph's new drawings
     * in a single transaction per glyph.
     */
    async addAxisWithStationCopies(
        plan: AxisStationCopyPlan,
        label: string = 'Add axis'
    ): Promise<void> {
        assertModelMutationAllowed();
        if (typeof window !== 'undefined') {
            await (window as Unsafe).fontManager?.hydrateAllLocalGlyphs?.();
        }
        if (plan.copies.length) {
            assertStationTopologyChangeAllowed(this);
        }
        const bridge = getWorkerUpdateBridge();
        if (
            getCurrentWindowFontModel() !== this ||
            !bridge?.applyLocalGeneratedYjsUpdate
        ) {
            throw new Error(
                'Adding an axis with stations needs the font that is open in this window.'
            );
        }

        beginLoadingCursor();
        beginStartupInteractionLock();
        try {
            const batch = await awaitStationWorkerBatch(
                'add the axis',
                window.fontManager.buildWorkerAddAxisWithStationCopiesBatch(
                    this.clonePlainValue(plan)
                )
            );
            if (
                getCurrentWindowFontModel() !== this ||
                getWorkerUpdateBridge() !== bridge
            ) {
                return;
            }
            applyWorkerGeneratedYjsUpdate(
                bridge as Parameters<typeof applyWorkerGeneratedYjsUpdate>[0],
                batch.update,
                buildInterpolationRustBatchOperations(batch.metadata).map(
                    (operation) => ({
                        ...operation,
                        compileChangeSource: 'station-topology',
                        compileEditType: 'station-topology'
                    })
                ),
                label,
                batch.updates?.length ? batch.updates : undefined
            );
        } finally {
            endStartupInteractionLock();
            endLoadingCursor();
        }
    }

    private async runStationTopologyWorkerBatch(options: {
        actionDescription: string;
        bridge: NonNullable<ReturnType<typeof getWorkerUpdateBridge>>;
        buildBatch: () => Promise<Unsafe>;
        collectOverrides: (
            metadata: Unsafe
        ) => Array<{ glyphName: string; layerId: string; layer: Unsafe }>;
        onBeforeRefine?: (metadata: Unsafe) => void;
        onApply: (resolved: {
            finalUpdate: Uint8Array;
            documentUpdates: Unsafe;
            metadata: Unsafe;
        }) => void;
        onAbort?: () => void;
        onNoEdits?: () => void;
        onError?: (error: unknown) => void;
    }): Promise<'applied' | 'aborted' | 'no-edits'> {
        beginLoadingCursor();
        beginStartupInteractionLock();
        try {
            const batchResult = await awaitStationWorkerBatch(
                options.actionDescription,
                options.buildBatch()
            );
            if (
                getCurrentWindowFontModel() !== this ||
                getWorkerUpdateBridge() !== options.bridge
            ) {
                options.onAbort?.();
                return 'aborted';
            }
            if (!workerBatchHasEdits(batchResult)) {
                options.onNoEdits?.();
                return 'no-edits';
            }

            let finalUpdate = batchResult.update;
            let documentUpdates = batchResult.updates;
            const metadata = batchResult.metadata;
            options.onBeforeRefine?.(metadata);

            const overrides = options.collectOverrides(metadata);
            if (overrides.length) {
                const refined = await awaitStationWorkerBatch(
                    options.actionDescription,
                    window.fontManager.buildWorkerRefineDrawingSnapshotsBatch(
                        batchResult.update,
                        overrides,
                        batchResult.updates
                    )
                );
                if (
                    getCurrentWindowFontModel() !== this ||
                    getWorkerUpdateBridge() !== options.bridge
                ) {
                    options.onAbort?.();
                    return 'aborted';
                }
                // The refined core packet carries the base batch's
                // transaction too, so it replaces the base packet even
                // when it is the empty update.
                finalUpdate = refined.update;
                if (refined.updates?.length) {
                    documentUpdates = mergeDocumentUpdatePackets(
                        documentUpdates,
                        refined.updates
                    );
                }
                const overrideByKey = new Map(
                    overrides.map((override) => [
                        `${override.glyphName}::${override.layerId}`,
                        override.layer
                    ])
                );
                for (const operation of metadata.layerOperations) {
                    const overrideDrawing = overrideByKey.get(
                        `${operation.glyphName}::${operation.layerId}`
                    );
                    if (overrideDrawing !== undefined) {
                        operation.newValue = overrideDrawing;
                    }
                }
            }

            options.onApply({ finalUpdate, documentUpdates, metadata });
            return 'applied';
        } catch (error) {
            options.onError?.(error);
            throw error;
        } finally {
            endStartupInteractionLock();
            endLoadingCursor();
        }
    }

    async removeStationsByIds(stationIds: string[]): Promise<boolean> {
        if (
            !(await this.prepareStationTopologyMutation(
                'edit “Remove station”'
            ))
        ) {
            return false;
        }
        const normalizedStationIds = Array.from(
            new Set(
                stationIds.filter(
                    (stationId): stationId is string =>
                        typeof stationId === 'string' && stationId.length > 0
                )
            )
        );
        if (!normalizedStationIds.length) {
            return false;
        }

        const previousStations = this._doc().masters.map(
            (station: Babelfont.Master) => this.clonePlainValue(station)
        );
        const nextStations = previousStations.filter(
            (station: Babelfont.Master) =>
                !normalizedStationIds.includes(station.id || '')
        );
        if (nextStations.length === previousStations.length) {
            return false;
        }

        const bridge = getWorkerUpdateBridge();

        if (
            getCurrentWindowFontModel() === this &&
            bridge?.applyLocalGeneratedYjsUpdate
        ) {
            const outcome = await this.runStationTopologyWorkerBatch({
                actionDescription: 'remove the station',
                bridge,
                buildBatch: () =>
                    window.fontManager.buildWorkerRemoveStationsBatch(
                        normalizedStationIds
                    ),
                // A drawing that was a free drawing before its station was
                // added becomes that free drawing again, in the same packet
                // and history item as the removal.
                collectOverrides: (metadata) =>
                    this.collectFormerFreeDrawingsAtStations(
                        normalizedStationIds,
                        metadata
                    ),
                onApply: ({ finalUpdate, documentUpdates, metadata }) => {
                    applyWorkerGeneratedYjsUpdate(
                        bridge,
                        finalUpdate,
                        buildInterpolationRustBatchOperations(metadata).map(
                            (operation) => {
                                const stationOperation = {
                                    ...operation,
                                    compileChangeSource: 'station-topology',
                                    compileEditType: 'station-topology'
                                };
                                // A drawing the removal rewrites instead of
                                // removing is a former free drawing coming
                                // back, whether the worker batch restored it or
                                // the refine above did.
                                const isObject = (value: unknown) =>
                                    !!value &&
                                    typeof value === 'object' &&
                                    !Array.isArray(value);
                                if (
                                    operation.op !== 'set' ||
                                    operation.applyMode !==
                                        'drawing-snapshot' ||
                                    !isObject(operation.oldValue) ||
                                    !isObject(operation.newValue)
                                ) {
                                    return stationOperation;
                                }
                                // Undo and redo replay these snapshots: the keys
                                // one side drops are deleted, not kept.
                                return {
                                    ...stationOperation,
                                    applyOldValue: withDroppedDrawingKeysAsNull(
                                        operation.oldValue,
                                        operation.newValue
                                    ),
                                    applyNewValue: withDroppedDrawingKeysAsNull(
                                        operation.newValue,
                                        operation.oldValue
                                    )
                                };
                            }
                        ),
                        'Remove station',
                        documentUpdates?.length ? documentUpdates : undefined
                    );
                }
            });
            return outcome === 'applied';
        }

        // Every glyph's plan is worked out, and refused, before anything
        // changes, so a refusal leaves the font as it was.
        const drawingPlans = (this._doc().glyphs ?? []).map(
            (glyphData: Babelfont.Glyph) => ({
                glyphName: glyphData.name as string,
                plan: planStationRemovalDrawings(
                    glyphData.name as string,
                    glyphData.layers ?? [],
                    normalizedStationIds
                )
            })
        );
        this.setLocalStationsList(nextStations);
        for (const { glyphName, plan } of drawingPlans) {
            if (!plan.removeIds.length && !plan.replacements.length) {
                continue;
            }
            const glyph = this.findGlyph(glyphName);
            if (!glyph) {
                throw new Error(
                    `Glyph “${glyphName}” disappeared while removing a station.`
                );
            }
            for (const { id, layer } of plan.replacements) {
                glyph._replaceDrawingRecord(id, layer);
            }
            for (const drawingId of plan.removeIds) {
                glyph.removeDrawingById(drawingId);
            }
        }

        const currentFont = (window as Unsafe).fontManager?.currentFont;
        currentFont?.markDirty?.('font-info-stations-list');
        return true;
    }

    /**
     * Index at which to insert a new glyph that belongs with `baseName`.
     * Strips a trailing `.NNN` so clipboard names like `a.001` still land
     * with the `a` / `a.NNN` family. Prefers immediately after the last
     * existing family sibling; otherwise appends.
     */
    findInsertIndexAfterName(baseName: string): number {
        let name = String(baseName || '').trim();
        if (!name || !Array.isArray(this._doc().glyphs)) {
            return this._doc().glyphs?.length ?? 0;
        }
        while (/\.\d{3,}$/.test(name)) {
            name = name.replace(/\.\d{3,}$/, '');
        }
        if (!name) {
            return this._doc().glyphs.length;
        }
        const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const numbered = new RegExp(`^${escaped}\\.\\d{3,}$`);
        let lastIndex = -1;
        for (let index = 0; index < this._doc().glyphs.length; index++) {
            const glyphName = this._doc().glyphs[index]?.name;
            if (
                typeof glyphName === 'string' &&
                (glyphName === name || numbered.test(glyphName))
            ) {
                lastIndex = index;
            }
        }
        return lastIndex >= 0 ? lastIndex + 1 : this._doc().glyphs.length;
    }

    /**
     * Add a new glyph to the font.
     *
     * Seeds one empty DefaultForMaster drawing for every font station, using
     * `Glyph.addDrawing()` so Python and the UI share the same constructor.
     * @example
     * glyph = font.addGlyph("myGlyph", "Base")
     */
    addGlyph(
        name: string,
        category: Babelfont.GlyphCategory | string = 'Base',
        options?: { insertIndex?: number }
    ): Glyph {
        assertModelMutationAllowed();
        assertCanAddGlyphs(1);
        if (this._hasKnownGlyphName(name)) {
            throw new Error(`Glyph “${name}” already exists in the font`);
        }
        const glyphData: Babelfont.Glyph = {
            name,
            category: Glyph.normalizeCategory(category),
            layers: [],
            exported: true,
            id: generateStableId()
        };
        assertModelMutationAllowed();
        const insertIndex =
            typeof options?.insertIndex === 'number' &&
            Number.isInteger(options.insertIndex) &&
            options.insertIndex >= 0 &&
            options.insertIndex <= this._doc().glyphs.length
                ? options.insertIndex
                : this._doc().glyphs.length;
        this._doc().glyphs.splice(insertIndex, 0, glyphData);
        this._glyphWrappers = null; // Invalidate cache
        this.invalidateGlyphNameIndex();
        this.invalidateReverseComponentIndex();
        const glyph = new Glyph(this._doc().glyphs, insertIndex, this);
        withSuppressedModelRecording(() => {
            for (const station of this._doc().masters) {
                const stationId = station?.id;
                if (typeof stationId !== 'string' || !stationId.length) {
                    continue;
                }
                glyph.addDrawing(
                    500,
                    {
                        type: 'DefaultForMaster',
                        master: stationId
                    },
                    stationId
                );
            }
        });
        try {
            recordAddAndMarkDirty(['glyphs', name], glyph.toJSON(), this);
        } catch (error) {
            this._doc().glyphs.splice(insertIndex, 1);
            this._glyphWrappers = null;
            this.invalidateGlyphNameIndex();
            this.invalidateReverseComponentIndex();
            throw error;
        }
        notifyCatalogGlyphCount();
        return glyph;
    }

    /** Add several Unicode-backed glyphs as one undoable document edit. */
    addGlyphs(
        glyphs: Array<{
            name: string;
            codepoints: number[];
            category?: Babelfont.GlyphCategory | string;
        }>
    ): Glyph[] {
        assertCanAddGlyphs(glyphs.length);
        return withBridgeTransaction(
            'Add glyphs',
            'model-edit',
            null,
            () =>
                glyphs.map((glyph) => {
                    const added = this.addGlyph(
                        glyph.name,
                        glyph.category || 'Base'
                    );
                    added.codepoints = glyph.codepoints;
                    return added;
                }),
            this
        );
    }

    /**
     * Count cleanup hits for a proposed glyph deletion and collect preview
     * details for the confirm dialog.
     */
    preflightDeleteGlyphs(names: Iterable<string>): GlyphDeletePreflight {
        const deletedNames = new Set(
            [...names].filter(
                (name) => typeof name === 'string' && name.length > 0
            )
        );
        const result: GlyphDeletePreflight = {
            featureReferences: 0,
            metricsKeyReferences: 0,
            componentReferences: 0,
            kerningPairReferences: 0,
            featureHits: [],
            metricsHits: [],
            componentGlyphNames: [],
            kerningStations: [],
            kerningLtrHits: [],
            kerningRtlHits: []
        };
        if (deletedNames.size === 0) {
            return result;
        }

        const metricsKeyHits = (rawKey: string | undefined): boolean =>
            metricsKeyReferencesAnyGlyph(this, rawKey, deletedNames);

        const pushFeatureHit = (
            kind: 'feature' | 'class' | 'prefix',
            name: string,
            code: string
        ) => {
            const tokenCount = countDeletedGlyphTokensInFeatureCode(
                code,
                deletedNames
            );
            if (tokenCount === 0) {
                return;
            }
            result.featureReferences += tokenCount;
            const lines = collectFeatureLinesReferencingDeletedGlyphs(
                code,
                deletedNames
            );
            if (lines.length > 0) {
                result.featureHits.push({ kind, name, lines });
            }
        };

        if (this._doc().features) {
            for (const [className, classData] of Object.entries(
                this._doc().features.classes || {}
            )) {
                const codeData = classData as { code?: string };
                if (codeData.code) {
                    pushFeatureHit('class', className, codeData.code);
                }
            }
            for (const [featureTag, featureData] of this._doc().features
                .features || []) {
                if (featureData?.code) {
                    pushFeatureHit(
                        'feature',
                        String(featureTag),
                        featureData.code
                    );
                }
            }
            for (const [prefixName, prefixData] of Object.entries(
                this._doc().features.prefixes || {}
            )) {
                const codeData = prefixData as { code?: string };
                if (codeData.code) {
                    pushFeatureHit('prefix', prefixName, codeData.code);
                }
            }
        }

        const componentGlyphNames = new Set<string>();

        for (
            let glyphIndex = 0;
            glyphIndex < this._doc().glyphs.length;
            glyphIndex++
        ) {
            const glyphData = this._doc().glyphs[glyphIndex];
            if (deletedNames.has(glyphData.name)) {
                continue;
            }
            const glyph = new Glyph(this._doc().glyphs, glyphIndex, this);
            let leftKey: string | null = null;
            let rightKey: string | null = null;

            if (metricsKeyHits(glyph.leftMetricsKey)) {
                result.metricsKeyReferences += 1;
                leftKey = glyph.leftMetricsKey || null;
            }
            if (metricsKeyHits(glyph.rightMetricsKey)) {
                result.metricsKeyReferences += 1;
                rightKey = glyph.rightMetricsKey || null;
            }

            if (Array.isArray(glyphData.layers)) {
                for (
                    let drawingIndex = 0;
                    drawingIndex < glyphData.layers.length;
                    drawingIndex++
                ) {
                    const drawing = new Drawing(
                        glyphData.layers,
                        drawingIndex,
                        glyph
                    );
                    if (metricsKeyHits(drawing.leftMetricsKey)) {
                        result.metricsKeyReferences += 1;
                        if (!leftKey) {
                            leftKey = drawing.leftMetricsKey || null;
                        }
                    }
                    if (metricsKeyHits(drawing.rightMetricsKey)) {
                        result.metricsKeyReferences += 1;
                        if (!rightKey) {
                            rightKey = drawing.rightMetricsKey || null;
                        }
                    }
                    for (const shape of glyphData.layers[drawingIndex]
                        ?.shapes || []) {
                        if (!shape || typeof shape !== 'object') continue;
                        const reference =
                            (shape as Unsafe).reference ??
                            (shape as Unsafe).Component?.reference;
                        if (
                            typeof reference === 'string' &&
                            deletedNames.has(reference)
                        ) {
                            result.componentReferences += 1;
                            componentGlyphNames.add(glyphData.name);
                        }
                    }
                }
            }

            if (leftKey || rightKey) {
                result.metricsHits.push({
                    glyphName: glyphData.name,
                    leftKey,
                    rightKey
                });
            }
        }

        result.componentGlyphNames = [...componentGlyphNames].sort((a, b) =>
            a.localeCompare(b)
        );

        const stations = this.stations || [];
        result.kerningStations = stations.map((station) => {
            const name = station.name;
            const label =
                typeof name === 'string'
                    ? name
                    : name && typeof name === 'object'
                      ? String(
                            (name as { dflt?: string; en?: string }).dflt ||
                                (name as { en?: string }).en ||
                                Object.values(name)[0] ||
                                station.id
                        )
                      : station.id;
            return { id: station.id, label };
        });

        const {
            relatedLeftKeys,
            relatedRightKeys,
            removedLeftKeys,
            removedRightKeys
        } = buildAffectedKerningKeys(
            deletedNames,
            this.first_kern_groups,
            this.second_kern_groups
        );

        const ltrHits = new Map<
            string,
            {
                left: string;
                right: string;
                values: Array<number | null>;
                willRemove: boolean;
            }
        >();
        const rtlHits = new Map<
            string,
            {
                left: string;
                right: string;
                values: Array<number | null>;
                willRemove: boolean;
            }
        >();
        const emptyValues = (): Array<number | null> =>
            stations.map(() => null);

        const collectKerningHits = (
            kerning: Parameters<typeof forEachKerningPair>[0],
            stationIndex: number,
            relatedFirst: Set<string>,
            relatedSecond: Set<string>,
            removedFirst: Set<string>,
            removedSecond: Set<string>,
            hits: typeof ltrHits
        ) => {
            forEachKerningPair(kerning, (left, right, value) => {
                if (
                    !kerningPairIsAffected(
                        left,
                        right,
                        relatedFirst,
                        relatedSecond
                    )
                ) {
                    return;
                }
                const key = `${left}\0${right}`;
                let hit = hits.get(key);
                if (!hit) {
                    hit = {
                        left,
                        right,
                        values: emptyValues(),
                        willRemove: kerningPairIsAffected(
                            left,
                            right,
                            removedFirst,
                            removedSecond
                        )
                    };
                    hits.set(key, hit);
                }
                hit.values[stationIndex] = value;
            });
        };

        stations.forEach((station, stationIndex) => {
            collectKerningHits(
                station.kerning,
                stationIndex,
                relatedLeftKeys,
                relatedRightKeys,
                removedLeftKeys,
                removedRightKeys,
                ltrHits
            );
            // RTL kerning pairs use second_kern_groups on the first side
            // and first_kern_groups on the second side.
            collectKerningHits(
                station.kerning_rtl,
                stationIndex,
                relatedRightKeys,
                relatedLeftKeys,
                removedRightKeys,
                removedLeftKeys,
                rtlHits
            );
        });

        const sortKernHits = (
            hits: Map<
                string,
                {
                    left: string;
                    right: string;
                    values: Array<number | null>;
                    willRemove: boolean;
                }
            >
        ) =>
            [...hits.values()].sort((a, b) => {
                if (a.willRemove !== b.willRemove) {
                    return a.willRemove ? -1 : 1;
                }
                return (
                    a.left.localeCompare(b.left) ||
                    a.right.localeCompare(b.right)
                );
            });

        result.kerningLtrHits = sortKernHits(ltrHits);
        result.kerningRtlHits = sortKernHits(rtlHits);
        result.kerningPairReferences =
            result.kerningLtrHits.filter((hit) => hit.willRemove).length +
            result.kerningRtlHits.filter((hit) => hit.willRemove).length;

        return result;
    }

    /**
     * Delete glyphs and clean font-owned references in one undoable
     * transaction. Always cleans features/classes/prefixes, metrics keys,
     * components, kerning (LTR + RTL), and kern-group membership (dropping
     * empty groups).
     */
    deleteGlyphs(names: Iterable<string>): void {
        assertModelMutationAllowed();

        const deletedNames = new Set<string>();
        for (const name of names) {
            if (typeof name === 'string' && name && this.findGlyph(name)) {
                deletedNames.add(name);
            }
        }
        if (deletedNames.size === 0) {
            return;
        }

        // Only loaded glyphs get their component and metrics-key references
        // cleaned: a delete in a partially loaded font waits until every
        // dependent glyph is loaded.
        const bridgeForSparse = getPatchSyncEngine();
        const sparseBlockers =
            bridgeForSparse?.hasSparseWorkingSet?.() &&
            typeof bridgeForSparse.listSparseWriteBlockers === 'function'
                ? bridgeForSparse.listSparseWriteBlockers([...deletedNames])
                : sparseRenameBlockers(deletedNames);
        if (sparseBlockers.length) {
            const shown = sparseBlockers.slice(0, 5).join(', ');
            const more = sparseBlockers.length > 5 ? ', …' : '';
            throw new Error(
                `Deleting has to wait until the glyphs that use it are loaded (${shown}${more}).`
            );
        }

        const codepointsByDeletedName = new Map<string, number[]>();
        for (const name of deletedNames) {
            const glyph = this.findGlyph(name);
            const codepoints = Array.isArray(glyph?.codepoints)
                ? glyph.codepoints.filter(
                      (value: unknown): value is number =>
                          typeof value === 'number' && Number.isFinite(value)
                  )
                : [];
            codepointsByDeletedName.set(name, codepoints);
        }

        const shouldClearMetricsKey = (rawKey: string | undefined): boolean =>
            metricsKeyReferencesAnyGlyph(this, rawKey, deletedNames);

        withBridgeTransaction(
            deletedNames.size === 1
                ? `Delete glyph ${[...deletedNames][0]}`
                : `Delete ${deletedNames.size} glyphs`,
            'model-edit',
            null,
            () => {
                assertModelMutationAllowed();
                const glyphsData = this._doc().glyphs;
                const glyphCount = Array.isArray(glyphsData)
                    ? glyphsData.length
                    : 0;
                for (let i = 0; i < glyphCount; i++) {
                    const rawGlyphEntry = glyphsData[i];
                    const rawGlyph =
                        typeof rawGlyphEntry?.toJSON === 'function'
                            ? rawGlyphEntry.toJSON()
                            : rawGlyphEntry;
                    if (!rawGlyph || typeof rawGlyph !== 'object') {
                        continue;
                    }
                    if (
                        typeof rawGlyph.name === 'string' &&
                        deletedNames.has(rawGlyph.name)
                    ) {
                        continue;
                    }
                    const hits = scanRawGlyphForReferenceHits(
                        rawGlyph,
                        shouldClearMetricsKey,
                        (ref) => deletedNames.has(ref)
                    );
                    if (
                        !hits.glyphLeftHit &&
                        !hits.glyphRightHit &&
                        !hits.drawingMetricsKeyHit &&
                        !hits.componentRefHit
                    ) {
                        continue;
                    }
                    const glyph = this._getGlyphWrapperAtIndex(i);
                    if (!glyph) {
                        continue;
                    }
                    if (hits.glyphLeftHit) {
                        glyph.leftMetricsKey = undefined;
                    }
                    if (hits.glyphRightHit) {
                        glyph.rightMetricsKey = undefined;
                    }
                    if (hits.drawingMetricsKeyHit) {
                        glyph._clearStoredDrawingMetricsKeysReferencing(
                            deletedNames,
                            this
                        );
                    }
                    if (hits.componentRefHit) {
                        glyph._removeStoredDrawingComponentReferences(
                            deletedNames
                        );
                    }
                }

                const { removedLeftKeys, removedRightKeys } =
                    buildAffectedKerningKeys(
                        deletedNames,
                        this.first_kern_groups,
                        this.second_kern_groups
                    );
                for (const station of this.stations || []) {
                    const currentKerning = station.kerning;
                    const nextKerning = filterKerningMap(
                        currentKerning,
                        removedLeftKeys,
                        removedRightKeys
                    );
                    if (!isDeepEqual(currentKerning, nextKerning)) {
                        station.kerning = nextKerning;
                    }
                    // RTL kerning pairs use second_kern_groups on the first
                    // side and first_kern_groups on the second side.
                    const currentRtlKerning = station.kerning_rtl;
                    const nextRtlKerning = filterKerningMap(
                        currentRtlKerning,
                        removedRightKeys,
                        removedLeftKeys
                    );
                    if (!isDeepEqual(currentRtlKerning, nextRtlKerning)) {
                        station.kerning_rtl = nextRtlKerning;
                    }
                }

                this._updateKerningGroups((groups) => {
                    if (!groups) return groups;
                    const next: Record<string, string[]> = {};
                    for (const [groupName, members] of Object.entries(groups)) {
                        const filtered = members.filter(
                            (member) => !deletedNames.has(member)
                        );
                        if (filtered.length > 0) {
                            next[groupName] = filtered;
                        }
                    }
                    return next;
                });

                this._rewriteFeaturesCode(
                    (code) =>
                        stripDeletedGlyphTokensFromClassCode(
                            code,
                            deletedNames
                        ),
                    (code) =>
                        commentOutFeatureLinesReferencingDeletedGlyphs(
                            code,
                            deletedNames
                        )
                );

                const removedByName = new Map<string, Unsafe>();
                const survivingGlyphs: Unsafe[] = [];
                const previousGlyphs = snapshotIfRustProxy(this._doc().glyphs);
                for (let i = 0; i < previousGlyphs.length; i += 1) {
                    const glyph = previousGlyphs[i];
                    const name = glyph?.name;
                    if (
                        typeof name === 'string' &&
                        deletedNames.has(name) &&
                        !removedByName.has(name)
                    ) {
                        removedByName.set(name, glyph);
                    } else {
                        survivingGlyphs.push(glyph);
                    }
                }
                this._doc().glyphs = survivingGlyphs;
                try {
                    for (const name of deletedNames) {
                        const removedGlyph = removedByName.get(name);
                        if (removedGlyph !== undefined) {
                            recordRemoveAndMarkDirty(
                                ['glyphs', name],
                                removedGlyph,
                                this
                            );
                        }
                    }
                } catch (error) {
                    this._doc().glyphs = previousGlyphs;
                    this._glyphWrappers = null;
                    this.invalidateGlyphNameIndex();
                    this.invalidateReverseComponentIndex();
                    throw error;
                }

                this._glyphWrappers = null;
                this.invalidateGlyphNameIndex();
                this.invalidateReverseComponentIndex();
            },
            this
        );

        applyGlyphDeleteUiContext(deletedNames, codepointsByDeletedName);
        notifyCatalogGlyphCount();
    }

    /**
     * Remove a glyph by name
     * @example
     * font.removeGlyph("oldGlyph")
     */
    removeGlyph(name: string): boolean {
        assertModelMutationAllowed();
        const index = this.findGlyphIndex(name);
        if (index >= 0) {
            assertModelMutationAllowed();
            const [removedGlyph] = this._doc().glyphs.splice(index, 1);
            if (removedGlyph === undefined) {
                return false;
            }
            this._glyphWrappers = null; // Invalidate cache
            this.invalidateGlyphNameIndex();
            this.invalidateReverseComponentIndex();
            try {
                recordRemoveAndMarkDirty(['glyphs', name], removedGlyph, this);
            } catch (error) {
                this._doc().glyphs.splice(index, 0, removedGlyph);
                this._glyphWrappers = null;
                this.invalidateGlyphNameIndex();
                this.invalidateReverseComponentIndex();
                throw error;
            }
            notifyCatalogGlyphCount();
            return true;
        }
        return false;
    }

    /**
     * Serialize the font back to a `.babelfont` JSON string, indented by two
     * spaces for readable diffs.
     *
     * With `glyphBodies`, only those glyphs keep their outlines, anchors,
     * guides and drawing libs; every other glyph keeps its drawing metadata
     * (ids, stations, widths) as a cheap stub. Serializers that write some
     * glyphs' files still see the whole glyph set and every station's drawings.
     *
     * A large font's string can go over the engine's string length limit;
     * `toJSONParts` serializes glyph by glyph instead.
     */
    toJSONString(options?: {
        compileFacing?: boolean;
        glyphBodies?: ReadonlySet<string>;
    }): string {
        const { data, replacer } = this.jsonSerialization(options);
        return JSON.stringify(data, replacer, 2);
    }

    /**
     * The same JSON as `toJSONString`, one string per glyph: see
     * `BabelfontJsonParts`. No string holds the whole font.
     */
    toJSONParts(options?: {
        compileFacing?: boolean;
        glyphBodies?: ReadonlySet<string>;
    }): BabelfontJsonParts {
        const { data, replacer } = this.jsonSerialization(options);
        const glyphs: unknown[] = Array.isArray(data?.glyphs)
            ? data.glyphs
            : [];
        const head = JSON.stringify(
            { ...data, glyphs: GLYPHS_PLACEHOLDER },
            replacer,
            2
        );
        const marker = JSON.stringify(GLYPHS_PLACEHOLDER);
        const at = head.indexOf(marker);
        if (
            !Array.isArray(data?.glyphs) ||
            at < 0 ||
            head.indexOf(marker, at + 1) >= 0
        ) {
            throw new Error('Cannot split the font JSON at its glyphs.');
        }
        return {
            before: head.slice(0, at),
            // JSON.stringify writes an array item it cannot represent as null.
            glyphs: glyphs.map(
                (glyph) => JSON.stringify(glyph, replacer, 2) ?? 'null'
            ),
            after: head.slice(at + marker.length)
        };
    }

    private jsonSerialization(options?: FontJSONOptions): {
        data: Unsafe;
        replacer: (key: string, value: Unsafe) => Unsafe;
    } {
        // Worker/Yjs/resting state is always logical. Only explicit export or
        // compile-facing callers request the physical automatic =+/- view.
        const compileFacing = options?.compileFacing === true;
        const glyphBodies = options?.glyphBodies;
        const rawDoc = JSON.parse(
            getRustDocBackend().doc_to_json(this._docHandle)
        ) as Unsafe;
        const data = glyphBodies
            ? {
                  ...rawDoc,
                  glyphs: (rawDoc.glyphs || []).map((glyph: Babelfont.Glyph) =>
                      glyphBodies.has(glyph.name)
                          ? glyph
                          : {
                                ...glyph,
                                layers: (glyph.layers || []).map(
                                    (drawing: Babelfont.Layer) => {
                                        const {
                                            shapes: _shapes,
                                            anchors: _anchors,
                                            guides: _guides,
                                            format_specific: _lib,
                                            ...metadata
                                        } = drawing;
                                        return metadata;
                                    }
                                )
                            }
                  )
              }
            : rawDoc;
        const stripNodeIds = (nodes: unknown[]): unknown[] =>
            nodes.map((node) => {
                if (!node || typeof node !== 'object') {
                    return node;
                }
                const { id: _id, ...nodeWithoutId } = node as Unsafe;
                return nodeWithoutId;
            });
        const drawingDataOverridesById = new Map<string, Unsafe>();
        if (compileFacing) {
            for (const glyph of this.glyphs) {
                for (const drawing of glyph.drawings ?? []) {
                    if (!drawing.isAutomaticAlignedDrawing()) continue;
                    const adjustedData = drawing.toCompileJSON() as Unsafe;
                    if (drawing.id && adjustedData) {
                        drawingDataOverridesById.set(drawing.id, adjustedData);
                    }
                }
            }
        }

        // Ignores `key`: `toJSONParts` serializes each glyph on its own.
        const replacer = (_key: string, value: Unsafe): Unsafe => {
            // Substitute offset-applied drawing data for automatic drawings with sidebearing keys
            if (
                drawingDataOverridesById.size > 0 &&
                value &&
                typeof value === 'object' &&
                !Array.isArray(value) &&
                typeof value.id === 'string' &&
                'width' in value &&
                'shapes' in value &&
                drawingDataOverridesById.has(value.id)
            ) {
                const override = drawingDataOverridesById.get(value.id);
                if (override !== value) {
                    return override;
                }
            }

            // When serializing shape objects, normalize normalizer wrappers
            // back to plain (untagged) babelfont Shape objects.
            //
            // Input wrappers can look like:
            //   { Path: {...}, nodes: [...], isInterpolated?: bool }
            //   { Component: {...}, isInterpolated?: bool }
            //
            // Output must be plain shapes for Rust serde untagged enums:
            //   { nodes: ..., closed: ... }  OR  { reference: ..., transform: ... }
            if (value && typeof value === 'object' && !Array.isArray(value)) {
                const hasPathWrapper =
                    'Path' in value &&
                    value.Path &&
                    typeof value.Path === 'object';
                const hasComponentWrapper =
                    'Component' in value &&
                    value.Component &&
                    typeof value.Component === 'object';
                const hasFlatPathFields = 'nodes' in value;
                const hasFlatComponentFields = 'reference' in value;

                // Normalize wrapped Path shape to unwrapped Path payload
                if (hasPathWrapper) {
                    const pathPayload =
                        value.Path && typeof value.Path === 'object'
                            ? value.Path
                            : null;
                    if (pathPayload) {
                        const { id: _id, ...result } = pathPayload;
                        if (!Array.isArray(result.nodes)) {
                            throw new TypeError(
                                'Path shape nodes must be arrays.'
                            );
                        }
                        result.nodes = stripNodeIds(result.nodes);
                        // Ensure `closed` field
                        if (!('closed' in result)) {
                            result.closed = false;
                        }
                        return result;
                    }
                }

                // Normalize wrapped Component shape to unwrapped Component payload
                if (hasComponentWrapper && !hasPathWrapper) {
                    const componentPayload =
                        value.Component && typeof value.Component === 'object'
                            ? value.Component
                            : null;
                    if (componentPayload) {
                        const { id: _id, ...result } = componentPayload;
                        // Convert array-format transforms to DecomposedAffine objects
                        // Rust expects {translation, scale, rotation, skew, order}, not [a,b,c,d,tx,ty]
                        if (Array.isArray(result.transform)) {
                            result.transform =
                                DecomposedAffineTransform.fromAffine(
                                    result.transform
                                );
                        }
                        return result;
                    }
                }

                // Normalize flat Component shapes with array transforms
                if (hasFlatComponentFields && Array.isArray(value.transform)) {
                    const { id: _id, ...result } = value;
                    return {
                        ...result,
                        transform: DecomposedAffineTransform.fromAffine(
                            value.transform
                        )
                    };
                }

                if (hasFlatComponentFields && 'id' in value) {
                    const { id: _id, ...result } = value;
                    return result;
                }

                // Ensure `closed` field for flat Path shapes (Y.Doc roundtrip can lose it)
                if (hasFlatPathFields) {
                    if (!Array.isArray(value.nodes)) {
                        throw new TypeError('Path shape nodes must be arrays.');
                    }
                    const { id: _id, ...result } = value;
                    return {
                        ...result,
                        nodes: stripNodeIds(value.nodes),
                        closed: 'closed' in value ? value.closed : false
                    };
                }
            }
            return value;
        };
        return { data, replacer };
    }

    /**
     * Create a Font instance from JSON string
     */
    static fromJSONString(json: string): Font {
        return new Font(JSON.parse(json));
    }

    /**
     * Create a Font instance from parsed JSON data
     */
    static fromData(data: Babelfont.Font): Font {
        return new Font(data);
    }

    get [Symbol.toStringTag](): string {
        return 'Font';
    }

    toString(): string {
        const familyName = formatReprName(this.names?.family_name);
        const glyphCount = this.glyphs?.length || 0;
        const stationCount = this.stations?.length || 0;
        const axisCount = this.axes?.length || 0;
        const info =
            stationCount > 1
                ? ` ${axisCount} axes, ${stationCount} stations`
                : '';
        return `<Font "${familyName}" ${glyphCount} glyphs${info}>`;
    }

    /**
     * Analyze a feature's code to determine if it contains GSUB and/or GPOS rules
     * @param featureTag - The 4-character feature tag (e.g., "liga", "kern")
     * @returns Object with hasGSUB and hasGPOS boolean flags
     * @example
     * const analysis = font.analyzeFeatureTables("liga")
     * if (analysis.hasGSUB) console.log("Feature has substitution rules")
     */
    analyzeFeatureTables(featureTag: string): {
        hasGSUB: boolean;
        hasGPOS: boolean;
    } {
        if (!this.features?.features) {
            return { hasGSUB: false, hasGPOS: false };
        }

        // Find the feature by tag
        const feature = this.features.features.find(
            ([tag]) => tag === featureTag
        );
        if (!feature) {
            return { hasGSUB: false, hasGPOS: false };
        }

        const code = feature[1].code || '';
        // Use a set to track visited features to prevent infinite recursion
        const visitedFeatures = new Set<string>([featureTag]);
        return this._analyzeOpenTypeCodeInternal(code, visitedFeatures);
    }

    /**
     * Analyze OpenType feature code to determine if it contains GSUB and/or GPOS rules
     * This is a general-purpose method that can analyze code from features, prefixes, or other sources
     * @param code - The AFDKO feature code to analyze
     * @returns Object with hasGSUB and hasGPOS boolean flags
     * @example
     * const analysis = font.analyzeOpenTypeCode("substitute a by b;")
     * if (analysis.hasGSUB) console.log("Code contains substitution rules")
     */
    analyzeOpenTypeCode(code: string): {
        hasGSUB: boolean;
        hasGPOS: boolean;
    } {
        // Use an empty set since we're analyzing standalone code without feature references
        return this._analyzeOpenTypeCodeInternal(code, new Set());
    }

    /**
     * Analyze a prefix's code to determine if it contains GSUB and/or GPOS rules
     * @param prefixName - The name of the prefix to analyze
     * @returns Object with hasGSUB and hasGPOS boolean flags
     * @example
     * const analysis = font.analyzePrefix("myLookup")
     * if (analysis.hasGSUB) console.log("Prefix contains substitution rules")
     */
    analyzePrefix(prefixName: string): {
        hasGSUB: boolean;
        hasGPOS: boolean;
    } {
        if (!this.features?.prefixes) {
            return { hasGSUB: false, hasGPOS: false };
        }

        const prefix = this.features.prefixes[prefixName];
        if (!prefix) {
            return { hasGSUB: false, hasGPOS: false };
        }

        const code = prefix.code || '';
        // Use an empty set since prefixes don't have feature tag references
        return this._analyzeOpenTypeCodeInternal(code, new Set());
    }

    /**
     * Internal method to analyze OpenType code for GSUB/GPOS content
     * Handles lookup references and feature references by parsing all features and prefixes
     * @param visitedFeatures - Set of feature tags already visited to prevent infinite recursion
     */
    private _analyzeOpenTypeCodeInternal(
        code: string,
        visitedFeatures: Set<string> = new Set()
    ): {
        hasGSUB: boolean;
        hasGPOS: boolean;
    } {
        // GSUB keywords from OpenType Feature File Specification
        const gsubKeywords = ['substitute', 'sub', 'reversesub', 'rsub'];

        // GPOS keywords from OpenType Feature File Specification
        const gposKeywords = ['position', 'pos', 'valueRecordDef', 'cursive'];

        let hasGSUB = false;
        let hasGPOS = false;

        // Check for direct GSUB keywords
        for (const keyword of gsubKeywords) {
            // Match keyword as whole word (not part of another word)
            const regex = new RegExp(`\\b${keyword}\\b`, 'i');
            if (regex.test(code)) {
                hasGSUB = true;
                break;
            }
        }

        // Check for direct GPOS keywords
        for (const keyword of gposKeywords) {
            const regex = new RegExp(`\\b${keyword}\\b`, 'i');
            if (regex.test(code)) {
                hasGPOS = true;
                break;
            }
        }

        // Check for feature references (e.g., "feature salt;" in aalt)
        const featureRefPattern = /\bfeature\s+([a-zA-Z0-9]{4})\s*;/g;
        const featureRefs: string[] = [];
        let match;
        while ((match = featureRefPattern.exec(code)) !== null) {
            const referencedTag = match[1];
            // Only process if we haven't visited this feature already
            if (!visitedFeatures.has(referencedTag)) {
                featureRefs.push(referencedTag);
            }
        }

        // Recursively analyze referenced features
        if (featureRefs.length > 0 && this.features?.features) {
            for (const refTag of featureRefs) {
                const refFeature = this.features.features.find(
                    ([tag]) => tag === refTag
                );
                if (refFeature) {
                    // Mark this feature as visited to prevent infinite recursion
                    const newVisited = new Set(visitedFeatures);
                    newVisited.add(refTag);
                    const refAnalysis = this._analyzeOpenTypeCodeInternal(
                        refFeature[1].code || '',
                        newVisited
                    );
                    if (refAnalysis.hasGSUB) hasGSUB = true;
                    if (refAnalysis.hasGPOS) hasGPOS = true;
                }
            }
        }

        // Check for lookup references (e.g., "lookup LOOKUP_NAME;")
        const lookupRefPattern = /lookup\s+([a-zA-Z_][a-zA-Z0-9_]*)\s*;/g;
        const lookupRefs: string[] = [];
        while ((match = lookupRefPattern.exec(code)) !== null) {
            lookupRefs.push(match[1]);
        }

        // If we found lookup references, analyze those lookups
        if (lookupRefs.length > 0) {
            for (const lookupName of lookupRefs) {
                const lookupAnalysis = this._analyzeLookupByName(
                    lookupName,
                    visitedFeatures
                );
                if (lookupAnalysis.hasGSUB) hasGSUB = true;
                if (lookupAnalysis.hasGPOS) hasGPOS = true;
            }
        }

        return { hasGSUB, hasGPOS };
    }

    /**
     * Find and analyze a named lookup in features or prefixes
     * @param visitedFeatures - Set of feature tags already visited to prevent infinite recursion
     */
    private _analyzeLookupByName(
        lookupName: string,
        visitedFeatures: Set<string> = new Set()
    ): {
        hasGSUB: boolean;
        hasGPOS: boolean;
    } {
        if (!this.features) {
            return { hasGSUB: false, hasGPOS: false };
        }

        // Search in prefixes
        if (this.features.prefixes) {
            const prefixCode = this.features.prefixes[lookupName];
            if (prefixCode?.code) {
                return this._analyzeOpenTypeCodeInternal(
                    prefixCode.code,
                    visitedFeatures
                );
            }
        }

        // Search in all features for named lookup blocks
        // Pattern: lookup NAME { ... } NAME;
        const lookupPattern = new RegExp(
            `lookup\\s+${lookupName}\\s*\\{([^}]+)\\}\\s*${lookupName}\\s*;`,
            'gs'
        );

        if (this.features.features) {
            for (const [, featureData] of this.features.features) {
                const featureCode = featureData.code || '';
                const lookupMatch = lookupPattern.exec(featureCode);
                if (lookupMatch) {
                    return this._analyzeOpenTypeCodeInternal(
                        lookupMatch[1],
                        visitedFeatures
                    );
                }
            }
        }

        // Also check prefixes for lookup blocks
        if (this.features.prefixes) {
            for (const prefixCode of Object.values(this.features.prefixes)) {
                const code = prefixCode.code || '';
                const lookupMatch = lookupPattern.exec(code);
                if (lookupMatch) {
                    return this._analyzeOpenTypeCodeInternal(
                        lookupMatch[1],
                        visitedFeatures
                    );
                }
            }
        }

        return { hasGSUB: false, hasGPOS: false };
    }

    /**
     * Whether mutations on this Font emit changes to patchSyncEngine/Yjs/undo.
     * `true` for live editor fonts; `false` for speculative `copy()` clones.
     */
    _trackChanges = true;

    /**
     * Fast main-thread subset TTF compile directly from Rust `RustDocStore`
     * for `<5 ms` live outline previews without worker round-trip overhead.
     */
    fastTtfPatch(subsetGlyphs?: string[], skipFeatures = false): Uint8Array {
        return getRustDocBackend().doc_compile(
            this._docHandle,
            JSON.stringify({
                subsetGlyphs: subsetGlyphs || undefined,
                skipFeatures
            })
        );
    }

    /**
     * Merge a speculative `Font.copy()` trial back into this live `Font` as
     * one atomic `patchSyncEngine` transaction (a single undo step).
     */
    applyDelta(trial: Font, label = 'Apply trial changes'): string[] {
        assertModelMutationAllowed();
        const changedGlyphs: string[] = [];
        const liveDoc = this._doc();
        const trialDoc = trial._doc();
        withBridgeTransaction(
            label,
            'apply-delta',
            null,
            () => {
                const trialGlyphs = new Map<string, Babelfont.Glyph>();
                for (const g of trialDoc.glyphs || []) {
                    if (g?.name) {
                        trialGlyphs.set(g.name, g);
                    }
                }
                // Remove glyphs deleted in trial first so indices are final before updates
                for (let i = (liveDoc.glyphs || []).length - 1; i >= 0; i--) {
                    const name = liveDoc.glyphs[i]?.name;
                    if (name && !trialGlyphs.has(name)) {
                        this.removeGlyph(name);
                        changedGlyphs.push(name);
                    }
                }
                const liveByName = new Map<string, number>();
                for (let i = 0; i < (liveDoc.glyphs || []).length; i++) {
                    const name = liveDoc.glyphs[i]?.name;
                    if (name) {
                        liveByName.set(name, i);
                    }
                }
                // Update modified glyphs and add new glyphs
                for (const [name, trialGlyph] of trialGlyphs) {
                    const trialJson = JSON.stringify(trialGlyph);
                    const liveIdx = liveByName.get(name);
                    if (liveIdx === undefined) {
                        const cloned = JSON.parse(trialJson) as Babelfont.Glyph;
                        liveDoc.glyphs.push(cloned);
                        this._glyphWrappers = null;
                        this.invalidateGlyphNameIndex();
                        this.invalidateReverseComponentIndex();
                        recordAddAndMarkDirty(['glyphs', name], cloned, this);
                        changedGlyphs.push(name);
                    } else {
                        const liveGlyph = liveDoc.glyphs[liveIdx];
                        if (JSON.stringify(liveGlyph) !== trialJson) {
                            const cloned = JSON.parse(
                                trialJson
                            ) as Babelfont.Glyph;
                            const prev = JSON.parse(
                                JSON.stringify(liveGlyph)
                            ) as Babelfont.Glyph;
                            liveDoc.glyphs[liveIdx] = cloned;
                            this._glyphWrappers = null;
                            this.invalidateReverseComponentIndex();
                            recordPathChangeAndMarkDirty(
                                ['glyphs', name],
                                prev,
                                cloned,
                                this
                            );
                            changedGlyphs.push(name);
                        }
                    }
                }
            },
            this
        );
        return changedGlyphs;
    }

    /**
     * Create an isolated O(1) copy-on-write clone of this font (`trackChanges = false`)
     * directly in Rust `RustDocStore` (Arc-per-glyph sharing, zero JS heap copy).
     * Mutations on the clone never touch Yjs, undo history, or UI state, and
     * can be compiled or shaped via `compile()` / `shape()` in Rust.
     */
    copy(): Font {
        const clonedHandle = copyRustDoc(this._docHandle);
        const clone = new Font(clonedHandle);
        clone._trackChanges = false;
        return clone;
    }

    /**
     * Compile this font (live or `copy()` clone) to binary TTF bytes via the
     * shared Rust `counterpunch-core` (`fontc`) kernel.
     */
    compile(options?: RustCompileOptions): Uint8Array {
        return getRustDocBackend().doc_compile(
            this._docHandle,
            JSON.stringify(options || {})
        );
    }

    /**
     * Compile and shape `text` using pure-Rust `harfrust` inside the shared
     * Rust WASM kernel.
     */
    shape(
        text: string,
        location?: Record<string, number>,
        features?: string[]
    ): unknown[] {
        if (typeof text !== 'string' || !text) {
            return [];
        }
        const raw = getRustDocBackend().doc_shape(
            this._docHandle,
            text,
            JSON.stringify(location || {}),
            JSON.stringify(features || [])
        );
        return JSON.parse(raw) as unknown[];
    }

    /**
     * Release the associated Rust `RustDocStore` handle immediately.
     */
    close(): void {
        if (this._docHandle > 0) {
            const h = this._docHandle;
            this._docHandle = 0;
            unregisterRustDocForGC(this);
            try {
                closeRustDoc(h);
            } catch {
                // Best-effort cleanup
            }
        }
    }
}

/**
 * Component bases and metrics-key glyph names stored on a glyph, including
 * background drawings. Used by the Rename Glyph(s) dialog to plan rewires.
 */
export function collectGlyphRenameReferences(
    font: Font,
    glyphName: string
): { references: string[]; components: string[] } {
    return (
        font.findGlyph(glyphName)?._collectRenameReferences() ?? {
            references: [],
            components: []
        }
    );
}
