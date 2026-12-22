import type { Babelfont } from '../babelfont';
import { normalizeAffineTransform } from '../glyph-path-geometry';
import {
    piecewiseLinearMap,
    type DesignspaceLocation,
    type NormalizedLocation
} from '../locations';

const ZERO_EPS = 1e-6;
const SEGMENT_EPS = 1e-4;

export type Support = Record<string, [number, number, number]>;

export interface DeltaVectorSegment {
    dx: number;
    dy: number;
}

export interface DeltaTrail {
    originX: number;
    originY: number;
    segments: DeltaVectorSegment[];
}

export interface NodeDeltaTrail extends DeltaTrail {
    isOffCurve: boolean;
}

export interface AnchorDeltaTrail extends DeltaTrail {
    name: string;
}

export interface ComponentRefDeltaTrail extends DeltaTrail {
    reference: string;
}

export interface GlyphInterpolationDeltas {
    nodes: NodeDeltaTrail[];
    anchors: AnchorDeltaTrail[];
    components: ComponentRefDeltaTrail[];
    width: DeltaTrail | null;
}

export interface DeltaStationInput {
    id?: string;
    location?: DesignspaceLocation | Record<string, number>;
}

export interface DeltaNodeInput {
    x?: number;
    y?: number;
    nodetype?: string;
}

export type DeltaTransformInput =
    Babelfont.Component['transform'] | readonly number[];

export interface DeltaPathLike {
    nodes?: readonly DeltaNodeInput[];
}

export interface DeltaComponentLike {
    reference?: string;
    transform?: DeltaTransformInput;
}

export interface DeltaWrappedShapeInput {
    isPath(): boolean;
    asPath(): DeltaPathLike;
    isComponent(): boolean;
    asComponent(): DeltaComponentLike;
}

export type DeltaShapeInput =
    DeltaWrappedShapeInput | (DeltaPathLike & DeltaComponentLike);

export interface DeltaAnchorInput {
    name?: string;
    x?: number;
    y?: number;
}

export interface DeltaDrawingInput {
    id?: string;
    width?: number;
    shapes?: readonly DeltaShapeInput[];
    anchors?: readonly DeltaAnchorInput[];
    location?: DesignspaceLocation | Record<string, number> | null;
    station?: Babelfont.LayerType | null;
    master?: Babelfont.LayerType | null;
    is_background?: boolean;
    is_feature_variation?: boolean;
}

export interface LiveDrawingDeltaOverride {
    drawingId: string;
    drawingData: Babelfont.Layer;
    widthOverride?: number | null;
}

/**
 * Normalize a designspace location against axis ranges, mapping axis
 * min/default/max from userspace into designspace when an axis `map` (avar)
 * is present.
 */
export function normalizeDesignspaceLocation(
    designLoc: DesignspaceLocation | Record<string, number>,
    axes: readonly Babelfont.Axis[]
): NormalizedLocation {
    const result: Record<string, number> = {};
    for (const axis of axes) {
        const tag = axis.tag;
        const userMin = Number(axis.min ?? axis.default ?? 0);
        const userDef = Number(axis.default ?? userMin);
        const userMax = Number(axis.max ?? userDef);
        const map =
            Array.isArray(axis.map) && axis.map.length > 0 ? axis.map : null;
        const dMin = map ? Number(piecewiseLinearMap(userMin, map)) : userMin;
        const dDef = map ? Number(piecewiseLinearMap(userDef, map)) : userDef;
        const dMax = map ? Number(piecewiseLinearMap(userMax, map)) : userMax;
        const raw = designLoc[tag];
        const v =
            raw !== undefined && Number.isFinite(Number(raw))
                ? Number(raw)
                : dDef;
        let norm = 0;
        if (v < dDef && dDef > dMin) {
            norm = (v - dDef) / (dDef - dMin);
        } else if (v > dDef && dMax > dDef) {
            norm = (v - dDef) / (dMax - dDef);
        }
        result[tag] = Math.max(-1, Math.min(1, norm));
    }
    return result as NormalizedLocation;
}

/**
 * Strip near-zero axis entries from a normalized location.
 */
function stripZeroAxes(loc: NormalizedLocation): Record<string, number> {
    const out: Record<string, number> = {};
    for (const [tag, value] of Object.entries(loc)) {
        const num = Number(value);
        if (Number.isFinite(num) && Math.abs(num) >= ZERO_EPS) {
            out[tag] = num;
        }
    }
    return out;
}

function normalizedLocationKey(loc: Record<string, number>): string {
    const entries = Object.entries(loc).sort(([a], [b]) =>
        a < b ? -1 : a > b ? 1 : 0
    );
    return entries.map(([tag, v]) => `${tag}:${v.toFixed(6)}`).join('|');
}

/**
 * Standard OpenType tent-function support scalar for a normalized location.
 */
export function supportScalar(
    location: Record<string, number>,
    support: Support
): number {
    let scalar = 1;
    for (const [tag, [lower, peak, upper]] of Object.entries(support)) {
        if (peak === 0) continue;
        if (lower > peak || peak > upper) continue;
        if (lower < 0 && upper > 0) continue;
        const v = location[tag] ?? 0;
        if (v === peak) continue;
        if (v <= lower || upper <= v) {
            return 0;
        }
        if (v < peak) {
            scalar *= (v - lower) / (peak - lower);
        } else {
            scalar *= (v - upper) / (peak - upper);
        }
    }
    return scalar;
}

function isSupersetOf(superset: Set<string>, subset: Set<string>): boolean {
    for (const item of subset) {
        if (!superset.has(item)) return false;
    }
    return true;
}

/**
 * OpenType VariationModel (matching fontTools.varLib.models.VariationModel)
 * for decomposing master/drawing values into per-region deltas and scalars.
 */
export class DeltaVariationModel {
    readonly locations: Record<string, number>[];
    readonly supports: Support[];
    readonly reverseMapping: number[];
    readonly deltaWeights: Array<Array<[number, number]>>;

    constructor(
        rawLocations: Record<string, number>[],
        axisOrder: readonly string[]
    ) {
        const axisPoints = new Map<string, Set<number>>();
        for (const loc of rawLocations) {
            const keys = Object.keys(loc);
            if (keys.length !== 1) continue;
            const axis = keys[0];
            let pts = axisPoints.get(axis);
            if (!pts) {
                pts = new Set<number>([0]);
                axisPoints.set(axis, pts);
            }
            pts.add(loc[axis]);
        }

        const axisOrderMap = new Map<string, number>();
        axisOrder.forEach((tag, index) => axisOrderMap.set(tag, index));

        const indexed = rawLocations.map((loc, origIndex) => ({
            loc,
            origIndex
        }));

        indexed.sort((a, b) =>
            compareMasterLocations(a.loc, b.loc, axisPoints, axisOrderMap)
        );

        this.locations = indexed.map((entry) => entry.loc);
        this.reverseMapping = indexed.map((entry) => entry.origIndex);
        this.supports = computeMasterSupports(this.locations);
        this.deltaWeights = this.locations.map((loc, i) => {
            const weights: Array<[number, number]> = [];
            for (let j = 0; j < i; j++) {
                const scalar = supportScalar(loc, this.supports[j]);
                if (scalar !== 0) {
                    weights.push([j, scalar]);
                }
            }
            return weights;
        });
    }

    getDeltas(masterValues: readonly number[]): number[] {
        const out = new Array<number>(this.locations.length);
        for (let i = 0; i < this.locations.length; i++) {
            let delta = masterValues[this.reverseMapping[i]];
            for (const [j, weight] of this.deltaWeights[i]) {
                delta -= weight === 1 ? out[j] : out[j] * weight;
            }
            out[i] = delta;
        }
        return out;
    }

    getScalars(location: Record<string, number>): number[] {
        return this.supports.map((support) => supportScalar(location, support));
    }
}

function compareMasterLocations(
    locA: Record<string, number>,
    locB: Record<string, number>,
    axisPoints: Map<string, Set<number>>,
    axisOrderMap: Map<string, number>
): number {
    const keysA = Object.keys(locA);
    const keysB = Object.keys(locB);

    // 1. Rank (number of non-zero axes) ascending
    if (keysA.length !== keysB.length) {
        return keysA.length - keysB.length;
    }

    // 2. Decreasing number of on-point axes
    let onPointA = 0;
    for (const axis of keysA) {
        if (axisPoints.get(axis)?.has(locA[axis])) onPointA++;
    }
    let onPointB = 0;
    for (const axis of keysB) {
        if (axisPoints.get(axis)?.has(locB[axis])) onPointB++;
    }
    if (onPointA !== onPointB) {
        return onPointB - onPointA;
    }

    // 3. Ordered axes by known axisOrder first, then lexicographical
    const sortAxes = (keys: string[]): string[] =>
        [...keys].sort((a, b) => {
            const oa = axisOrderMap.get(a) ?? 0x10000;
            const ob = axisOrderMap.get(b) ?? 0x10000;
            if (oa !== ob) return oa - ob;
            return a < b ? -1 : a > b ? 1 : 0;
        });
    const orderedA = sortAxes(keysA);
    const orderedB = sortAxes(keysB);

    for (let i = 0; i < orderedA.length; i++) {
        const oa = axisOrderMap.get(orderedA[i]) ?? 0x10000;
        const ob = axisOrderMap.get(orderedB[i]) ?? 0x10000;
        if (oa !== ob) return oa - ob;
    }
    for (let i = 0; i < orderedA.length; i++) {
        if (orderedA[i] !== orderedB[i]) {
            return orderedA[i] < orderedB[i] ? -1 : 1;
        }
    }

    // 4. Sign (-1 before +1), then absolute value ascending
    for (const axis of orderedA) {
        const va = locA[axis];
        const vb = locB[axis];
        const sa = va < 0 ? -1 : va > 0 ? 1 : 0;
        const sb = vb < 0 ? -1 : vb > 0 ? 1 : 0;
        if (sa !== sb) return sa - sb;
        const absDiff = Math.abs(va) - Math.abs(vb);
        if (absDiff !== 0) return absDiff;
    }
    return 0;
}

function computeMasterSupports(
    locations: readonly Record<string, number>[]
): Support[] {
    const minV: Record<string, number> = {};
    const maxV: Record<string, number> = {};
    for (const loc of locations) {
        for (const [axis, value] of Object.entries(loc)) {
            if (!(axis in minV) || value < minV[axis]) minV[axis] = value;
            if (!(axis in maxV) || value > maxV[axis]) maxV[axis] = value;
        }
    }

    const regions: Support[] = locations.map((loc) => {
        const region: Support = {};
        for (const [axis, value] of Object.entries(loc)) {
            if (value > 0) {
                region[axis] = [0, value, maxV[axis]];
            } else {
                region[axis] = [minV[axis], value, 0];
            }
        }
        return region;
    });

    const supports: Support[] = [];
    for (let i = 0; i < regions.length; i++) {
        const region = regions[i];
        const locAxes = new Set(Object.keys(region));
        for (let j = 0; j < i; j++) {
            const prevRegion = regions[j];
            if (!isSupersetOf(locAxes, new Set(Object.keys(prevRegion)))) {
                continue;
            }
            let relevant = true;
            for (const axis of Object.keys(region)) {
                const [lower, peak, upper] = region[axis];
                const prevTuple = prevRegion[axis];
                if (
                    !prevTuple ||
                    !(
                        prevTuple[1] === peak ||
                        (lower < prevTuple[1] && prevTuple[1] < upper)
                    )
                ) {
                    relevant = false;
                    break;
                }
            }
            if (!relevant) continue;

            let bestAxes: Support = {};
            let bestRatio = -1;
            for (const axis of Object.keys(prevRegion)) {
                const val = prevRegion[axis][1];
                const [lower, locV, upper] = region[axis];
                let newLower = lower;
                let newUpper = upper;
                let ratio: number;
                if (val < locV) {
                    newLower = val;
                    ratio = (val - locV) / (lower - locV);
                } else if (locV < val) {
                    newUpper = val;
                    ratio = (val - locV) / (upper - locV);
                } else {
                    continue;
                }
                if (ratio > bestRatio) {
                    bestAxes = {};
                    bestRatio = ratio;
                }
                if (ratio === bestRatio) {
                    bestAxes[axis] = [newLower, locV, newUpper];
                }
            }
            for (const [axis, bounds] of Object.entries(bestAxes)) {
                region[axis] = bounds;
            }
        }
        supports.push(region);
    }
    return supports;
}

interface ResolvedPath {
    nodes: readonly DeltaNodeInput[];
}

interface ResolvedComponent {
    reference: string;
    transform?: DeltaTransformInput;
}

interface ResolvedDrawingEntry {
    id: string;
    priority: number;
    normLoc: Record<string, number>;
    paths: ResolvedPath[];
    components: ResolvedComponent[];
    anchorsByName: Map<string, { x: number; y: number }>;
    width: number;
}

function getLayerType(drawing: DeltaDrawingInput): Babelfont.LayerType | null {
    return drawing.station ?? drawing.master ?? null;
}

function resolveDrawingDesignLocation(
    drawing: DeltaDrawingInput,
    stationsById: Map<string, DeltaStationInput>
): DesignspaceLocation | null {
    const layerType = getLayerType(drawing);
    if (layerType?.type === 'DefaultForMaster' && layerType.master) {
        const station = stationsById.get(layerType.master);
        if (station?.location) {
            return station.location as DesignspaceLocation;
        }
    }
    if (drawing.location && Object.keys(drawing.location).length > 0) {
        return drawing.location as DesignspaceLocation;
    }
    if (layerType?.type === 'DefaultForMaster') {
        return {};
    }
    return null;
}

function layerTypePriority(
    layerType: Babelfont.LayerType | null,
    isLiveOverride: boolean
): number {
    if (isLiveOverride) return 4;
    if (layerType?.type === 'DefaultForMaster') return 3;
    if (layerType?.type === 'AssociatedWithMaster') return 2;
    return 1;
}

function isWrappedShape(
    shape: DeltaShapeInput
): shape is DeltaWrappedShapeInput {
    return (
        'isPath' in shape &&
        typeof shape.isPath === 'function' &&
        'isComponent' in shape &&
        typeof shape.isComponent === 'function'
    );
}

function extractPaths(shapes?: readonly DeltaShapeInput[]): ResolvedPath[] {
    if (!Array.isArray(shapes)) return [];
    const paths: ResolvedPath[] = [];
    for (const shape of shapes) {
        if (isWrappedShape(shape)) {
            if (shape.isPath()) {
                const path = shape.asPath();
                if (Array.isArray(path.nodes)) {
                    paths.push({ nodes: path.nodes });
                }
            }
        } else if (Array.isArray(shape.nodes)) {
            paths.push({ nodes: shape.nodes });
        }
    }
    return paths;
}

function extractComponents(
    shapes?: readonly DeltaShapeInput[]
): ResolvedComponent[] {
    if (!Array.isArray(shapes)) return [];
    const components: ResolvedComponent[] = [];
    for (const shape of shapes) {
        if (isWrappedShape(shape)) {
            if (shape.isComponent()) {
                const comp = shape.asComponent();
                if (typeof comp.reference === 'string') {
                    components.push({
                        reference: comp.reference,
                        transform: comp.transform
                    });
                }
            }
        } else if (typeof shape.reference === 'string') {
            components.push({
                reference: shape.reference,
                transform: shape.transform
            });
        }
    }
    return components;
}

function extractAnchorsByName(
    anchors?: readonly DeltaAnchorInput[]
): Map<string, { x: number; y: number }> {
    const map = new Map<string, { x: number; y: number }>();
    if (!Array.isArray(anchors)) return map;
    for (const anchor of anchors) {
        if (!anchor || typeof anchor.name !== 'string' || !anchor.name)
            continue;
        if (!map.has(anchor.name)) {
            map.set(anchor.name, {
                x: Number(anchor.x) || 0,
                y: Number(anchor.y) || 0
            });
        }
    }
    return map;
}

function buildTrailFromModel(
    model: DeltaVariationModel,
    scalars: readonly number[],
    xs: readonly number[],
    ys: readonly number[]
): DeltaTrail | null {
    const dxList = model.getDeltas(xs);
    const dyList = model.getDeltas(ys);
    const segments: DeltaVectorSegment[] = [];
    for (let i = 1; i < scalars.length; i++) {
        const s = scalars[i];
        if (s === 0) continue;
        const dx = dxList[i] * s;
        const dy = dyList[i] * s;
        if (Math.hypot(dx, dy) >= SEGMENT_EPS) {
            segments.push({ dx, dy });
        }
    }
    if (segments.length === 0) return null;
    return {
        originX: dxList[0],
        originY: dyList[0],
        segments
    };
}

/**
 * Compute per-region interpolation delta trails starting from the default
 * drawing for all compatible nodes, anchors, component reference points,
 * and advance width at `currentNormalizedLocation`.
 */
export function computeGlyphInterpolationDeltas(params: {
    axes: readonly Babelfont.Axis[];
    stations: readonly DeltaStationInput[];
    drawings: readonly DeltaDrawingInput[];
    currentNormalizedLocation: NormalizedLocation;
    liveOverride?: LiveDrawingDeltaOverride | null;
}): GlyphInterpolationDeltas | null {
    const {
        axes,
        stations,
        drawings,
        currentNormalizedLocation,
        liveOverride
    } = params;

    if (!axes.length || drawings.length < 2) {
        return null;
    }

    const currentNorm = stripZeroAxes(currentNormalizedLocation);
    if (Object.keys(currentNorm).length === 0) {
        // At the default location: all region scalars for i >= 1 are 0.
        return null;
    }

    const stationsById = new Map<string, DeltaStationInput>();
    for (const station of stations) {
        if (station.id) stationsById.set(station.id, station);
    }

    const byLocKey = new Map<string, ResolvedDrawingEntry>();
    for (const drawing of drawings) {
        if (drawing.is_background || drawing.is_feature_variation) continue;
        const designLoc = resolveDrawingDesignLocation(drawing, stationsById);
        if (!designLoc) continue;

        const normLoc = stripZeroAxes(
            normalizeDesignspaceLocation(designLoc, axes)
        );
        const key = normalizedLocationKey(normLoc);
        const id = drawing.id ?? '';
        const isLive = Boolean(liveOverride && id === liveOverride.drawingId);
        const priority = layerTypePriority(getLayerType(drawing), isLive);

        const existing = byLocKey.get(key);
        if (existing && existing.priority >= priority) {
            continue;
        }

        const sourceShapes = isLive
            ? liveOverride!.drawingData.shapes
            : drawing.shapes;
        const sourceAnchors = isLive
            ? liveOverride!.drawingData.anchors
            : drawing.anchors;
        const sourceWidth =
            isLive &&
            typeof liveOverride!.widthOverride === 'number' &&
            Number.isFinite(liveOverride!.widthOverride)
                ? liveOverride!.widthOverride
                : isLive
                  ? Number(liveOverride!.drawingData.width) || 0
                  : Number(drawing.width) || 0;

        byLocKey.set(key, {
            id,
            priority,
            normLoc,
            paths: extractPaths(sourceShapes),
            components: extractComponents(sourceShapes),
            anchorsByName: extractAnchorsByName(sourceAnchors),
            width: sourceWidth
        });
    }

    const entries = Array.from(byLocKey.values());
    const defaultEntryIndex = entries.findIndex(
        (entry) => Object.keys(entry.normLoc).length === 0
    );
    if (defaultEntryIndex === -1 || entries.length < 2) {
        return null;
    }

    const axisOrder = axes.map((axis) => axis.tag);
    const fullModel = new DeltaVariationModel(
        entries.map((entry) => entry.normLoc),
        axisOrder
    );
    const fullScalars = fullModel.getScalars(currentNorm);

    const subModelCache = new Map<
        string,
        { model: DeltaVariationModel; scalars: number[] }
    >();
    const getModelForSubset = (
        indices: number[]
    ): { model: DeltaVariationModel; scalars: number[] } | null => {
        if (indices.length < 2) return null;
        if (indices.length === entries.length) {
            return { model: fullModel, scalars: fullScalars };
        }
        const cacheKey = indices.join(',');
        const cached = subModelCache.get(cacheKey);
        if (cached) return cached;
        const model = new DeltaVariationModel(
            indices.map((idx) => entries[idx].normLoc),
            axisOrder
        );
        const scalars = model.getScalars(currentNorm);
        const result = { model, scalars };
        subModelCache.set(cacheKey, result);
        return result;
    };

    const defaultEntry = entries[defaultEntryIndex];

    // 1. Nodes (all on-curve and off-curve points across compatible contours)
    const nodes: NodeDeltaTrail[] = [];
    const defaultPathCount = defaultEntry.paths.length;
    for (let contourIdx = 0; contourIdx < defaultPathCount; contourIdx++) {
        const defaultNodes = defaultEntry.paths[contourIdx].nodes;
        if (!Array.isArray(defaultNodes) || defaultNodes.length === 0) continue;

        const compatibleIndices: number[] = [];
        for (let eIdx = 0; eIdx < entries.length; eIdx++) {
            const entry = entries[eIdx];
            if (
                entry.paths.length === defaultPathCount &&
                entry.paths[contourIdx]?.nodes?.length === defaultNodes.length
            ) {
                compatibleIndices.push(eIdx);
            }
        }
        const subset = getModelForSubset(compatibleIndices);
        if (!subset) continue;

        for (let nodeIdx = 0; nodeIdx < defaultNodes.length; nodeIdx++) {
            const xs = compatibleIndices.map(
                (eIdx) =>
                    Number(entries[eIdx].paths[contourIdx].nodes[nodeIdx].x) ||
                    0
            );
            const ys = compatibleIndices.map(
                (eIdx) =>
                    Number(entries[eIdx].paths[contourIdx].nodes[nodeIdx].y) ||
                    0
            );
            const trail = buildTrailFromModel(
                subset.model,
                subset.scalars,
                xs,
                ys
            );
            if (trail) {
                const defaultNode = defaultNodes[nodeIdx];
                const isOffCurve = defaultNode.nodetype === 'OffCurve';
                nodes.push({ ...trail, isOffCurve });
            }
        }
    }

    // 2. Anchors (matched by name)
    const anchors: AnchorDeltaTrail[] = [];
    for (const [anchorName] of defaultEntry.anchorsByName) {
        const compatibleIndices: number[] = [];
        for (let eIdx = 0; eIdx < entries.length; eIdx++) {
            if (entries[eIdx].anchorsByName.has(anchorName)) {
                compatibleIndices.push(eIdx);
            }
        }
        const subset = getModelForSubset(compatibleIndices);
        if (!subset) continue;

        const xs = compatibleIndices.map(
            (eIdx) => entries[eIdx].anchorsByName.get(anchorName)!.x
        );
        const ys = compatibleIndices.map(
            (eIdx) => entries[eIdx].anchorsByName.get(anchorName)!.y
        );
        const trail = buildTrailFromModel(subset.model, subset.scalars, xs, ys);
        if (trail) {
            anchors.push({ ...trail, name: anchorName });
        }
    }

    // 3. Component reference points (tx, ty matched by index and reference name)
    const components: ComponentRefDeltaTrail[] = [];
    const defaultCompCount = defaultEntry.components.length;
    for (let compIdx = 0; compIdx < defaultCompCount; compIdx++) {
        const refName = defaultEntry.components[compIdx].reference;
        const compatibleIndices: number[] = [];
        for (let eIdx = 0; eIdx < entries.length; eIdx++) {
            const comp = entries[eIdx].components[compIdx];
            if (comp && comp.reference === refName) {
                compatibleIndices.push(eIdx);
            }
        }
        const subset = getModelForSubset(compatibleIndices);
        if (!subset) continue;

        const xs: number[] = [];
        const ys: number[] = [];
        for (const eIdx of compatibleIndices) {
            const [, , , , tx, ty] = normalizeAffineTransform(
                entries[eIdx].components[compIdx].transform as
                    Babelfont.Component['transform'] | undefined
            );
            xs.push(tx);
            ys.push(ty);
        }
        const trail = buildTrailFromModel(subset.model, subset.scalars, xs, ys);
        if (trail) {
            components.push({ ...trail, reference: refName });
        }
    }

    // 4. Advance width
    const widthDeltas = fullModel.getDeltas(entries.map((e) => e.width));
    const widthSegments: DeltaVectorSegment[] = [];
    for (let i = 1; i < fullScalars.length; i++) {
        const s = fullScalars[i];
        if (s === 0) continue;
        const dx = widthDeltas[i] * s;
        if (Math.abs(dx) >= SEGMENT_EPS) {
            widthSegments.push({ dx, dy: 0 });
        }
    }
    const width: DeltaTrail | null =
        widthSegments.length > 0
            ? {
                  originX: widthDeltas[0],
                  originY: 0,
                  segments: widthSegments
              }
            : null;

    if (
        nodes.length === 0 &&
        anchors.length === 0 &&
        components.length === 0 &&
        width === null
    ) {
        return null;
    }

    return { nodes, anchors, components, width };
}
