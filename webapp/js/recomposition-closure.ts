import type { WorkerReplayTarget } from './change-log';
import { recordCompileBenchRecomposition } from './compile-bench-probe';
import {
    deriveGlyphNameFromPath,
    getDrawingTouchKey,
    getPathSegments,
    isDerivedDrawingChangePath,
    normalizeWorkerReplayTargets
} from './change-log';

export type RecompositionEditKind =
    'outline' | 'anchor' | 'sidebearing' | 'component';
export type RecompositionScope = 'visible' | 'all';
export type RecompositionSourceTarget = WorkerReplayTarget & { hint?: string };
export type RecompositionClosure = {
    allTargets: WorkerReplayTarget[];
    recomposeTargets: WorkerReplayTarget[];
    invalidateTargets: WorkerReplayTarget[];
    dependentTargets: WorkerReplayTarget[];
    affectedGlyphNames: Set<string>;
    recomposeGlyphNames: Set<string>;
    invalidateGlyphNames: Set<string>;
};
export interface FontModelLike {
    findGlyph?: (name: string) => GlyphLike | null | undefined;
    collectComponentDependentGlyphs?: (
        g: Iterable<string>,
        o?: {
            includeSourceGlyphNames?: boolean;
            retainGlyphNames?: Set<string>;
        }
    ) => Set<string>;
    rebuildAutomaticCompositesForGlyphs?: (
        g: Iterable<string>,
        o?: {
            allowedGlyphNames?: Set<string>;
            preferredDrawingId?: string;
            preferredSourceGlyphName?: string;
            preserveGlyphNames?: Set<string>;
        }
    ) => Set<string>;
    recomputeMetricsKeys?: (
        g: Set<string>,
        o?: {
            allowedGlyphNames?: Set<string>;
            skipAutomaticCompositeRebuild?: boolean;
            skipInitialAutomaticCompositeRebuild?: boolean;
            preserveGlyphNames?: Set<string>;
        }
    ) => Set<string>;
    collectMetricsKeyDependentGlyphs?: (g: Iterable<string>) => Set<string>;
    collectMetricsKeyPrerequisiteGlyphs?: (g: Iterable<string>) => Set<string>;
    invalidateLayoutCachesForGlyphs?: (g: Set<string>) => void;
}
export interface GlyphLike {
    name?: string;
    findDrawingById?: (id: string) => DrawingLike | null | undefined;
    layers?: Array<{ id?: string }>;
}
export interface DrawingLike {
    id?: string;
    getMatchingDrawingOnGlyph?: (g: string) => DrawingLike | null;
    isAutomaticAlignedDrawing?: () => boolean;
}
export interface RecordingSuppressor {
    runWithoutRecording?: <T>(fn: () => T) => T;
}
type OpLike = {
    path?: Array<string | number>;
    applyPath?: Array<string | number>;
    applyMode?: string;
    applyOldValue?: unknown;
    applyNewValue?: unknown;
    oldValue?: unknown;
    newValue?: unknown;
};
type EntryLike = {
    path: string;
    oldValue?: unknown;
    newValue?: unknown;
    replayOldValue?: unknown;
    replayNewValue?: unknown;
    compileEditType?: string | null;
};
type SrcCtx = {
    glyphName: string | null | undefined;
    activeDrawingId: string | null | undefined;
    sourceDrawing: DrawingLike | null;
};

const hasField = (s: unknown, f: string): boolean =>
    Boolean(
        s &&
        typeof s === 'object' &&
        !Array.isArray(s) &&
        f in (s as Record<string, unknown>)
    );

export function deriveEditKindsFromOperations(
    ops: OpLike[]
): Set<RecompositionEditKind> {
    const k = new Set<RecompositionEditKind>();
    for (const op of ops) {
        const p = op.applyPath ?? op.path ?? [];
        if (p.length < 4 || p[0] !== 'glyphs' || p[2] !== 'layers') continue;
        if (p.length >= 5) {
            const f = p[4];
            if (p.length === 5 && f === 'width') k.add('sidebearing');
            else if (
                f === 'anchors' ||
                f === 'anchorsById' ||
                f === 'anchorOrder'
            )
                k.add('anchor');
            else if (f === 'nodes' || f === 'nodePositionsById')
                k.add('outline');
            else if (
                f === 'shapes' ||
                f === 'geometryTopology' ||
                f === 'shapeDataById' ||
                f === 'shapeOrder'
            ) {
                k.add('outline');
                k.add('component');
            }
        } else if (op.applyMode === 'drawing-snapshot') {
            const ov = op.applyOldValue ?? op.oldValue,
                nv = op.applyNewValue ?? op.newValue;
            if (hasField(ov, 'width') || hasField(nv, 'width'))
                k.add('sidebearing');
            if (hasField(ov, 'anchors') || hasField(nv, 'anchors'))
                k.add('anchor');
            if (hasField(ov, 'shapes') || hasField(nv, 'shapes')) {
                k.add('outline');
                k.add('component');
            }
        }
    }
    return k;
}

export function deriveEditKindsFromChangeLogEntries(
    entries: EntryLike[]
): Set<RecompositionEditKind> {
    const k = deriveEditKindsFromOperations(
        entries.map((e) => {
            const path = getPathSegments(e.path);
            return {
                path,
                applyMode:
                    path.length === 4 &&
                    path[0] === 'glyphs' &&
                    path[2] === 'layers'
                        ? 'drawing-snapshot'
                        : 'default',
                oldValue: e.replayOldValue ?? e.oldValue,
                newValue: e.replayNewValue ?? e.newValue
            };
        })
    );
    for (const e of entries) {
        if (
            e.compileEditType === 'anchor' ||
            e.compileEditType === 'outline' ||
            e.compileEditType === 'component'
        )
            k.add(e.compileEditType);
    }
    return k;
}

export function historyItemHasDerivedDrawingWrites(item: {
    originatingGlyphName?: string | null;
    entries: Array<{ path: string }>;
    workerReplayTargets?: WorkerReplayTarget[] | null;
}): boolean {
    const orig = item.originatingGlyphName ?? null;
    if (!orig) return false;
    return (
        item.entries.some((e) => {
            const g = deriveGlyphNameFromPath(e.path);
            return Boolean(g && g !== orig);
        }) || (item.workerReplayTargets ?? []).some((t) => t.glyphName !== orig)
    );
}

export const shouldResettleDerivedDrawingsOnHistoryReplay = (
    item: {
        originatingGlyphName?: string | null;
        entries: EntryLike[];
        workerReplayTargets?: WorkerReplayTarget[] | null;
    },
    hasFontModel: boolean
): boolean =>
    hasFontModel &&
    historyItemHasDerivedDrawingWrites(item) &&
    deriveEditKindsFromChangeLogEntries(
        item.entries.filter(
            (e) =>
                !isDerivedDrawingChangePath(e.path, item.originatingGlyphName)
        )
    ).size > 0;

function resolveDep(
    fm: FontModelLike,
    g: string,
    id: string | null | undefined,
    src: DrawingLike | null
): DrawingLike | null {
    const glyph = fm.findGlyph?.(g);
    if (!glyph) return null;
    const m =
        (id ? glyph.findDrawingById?.(id) : null) ??
        src?.getMatchingDrawingOnGlyph?.(g) ??
        null;
    return m?.id ? m : null;
}

export function resolveDependentDrawingTarget(
    fm: FontModelLike,
    g: string,
    id: string | null | undefined,
    src: DrawingLike | null
): WorkerReplayTarget | null {
    const m = resolveDep(fm, g, id, src);
    return m?.id ? { glyphName: g, layerId: m.id } : null;
}

function buildTargets(
    fm: FontModelLike,
    names: Iterable<string>,
    srcNames: Set<string>,
    ctxs: SrcCtx[]
): WorkerReplayTarget[] {
    const out: WorkerReplayTarget[] = [];
    for (const g of names) {
        if (srcNames.has(g)) continue;
        for (const c of ctxs) {
            const t = resolveDependentDrawingTarget(
                fm,
                g,
                c.activeDrawingId,
                c.sourceDrawing
            );
            if (t) out.push(t);
        }
    }
    return normalizeWorkerReplayTargets(out);
}

let visKey = '',
    visModel: WeakRef<FontModelLike> | null = null;
let visRes: { inv: Set<string>; prereq: Set<string> } | null = null;

export function computeDrawingRecompositionClosure(options: {
    sourceTargets: RecompositionSourceTarget[];
    editKinds: Set<RecompositionEditKind>;
    scope: RecompositionScope;
    fontModel: FontModelLike;
    activeDrawingId?: string | null;
    sourceGlyphName?: string | null;
    suppressor?: RecordingSuppressor | null;
    visibleGlyphNames?: Iterable<string>;
    preserveGlyphNames?: Set<string>;
}): RecompositionClosure {
    const t0 = performance.now();
    const fin = (c: RecompositionClosure) => {
        recordCompileBenchRecomposition('closure', performance.now() - t0, {
            glyphCount: c.affectedGlyphNames.size
        });
        return c;
    };
    const {
        sourceTargets,
        editKinds,
        scope,
        fontModel: fm,
        activeDrawingId,
        sourceGlyphName,
        suppressor,
        visibleGlyphNames,
        preserveGlyphNames
    } = options;
    if (!fm)
        return fin({
            allTargets: normalizeWorkerReplayTargets(sourceTargets),
            recomposeTargets: [],
            invalidateTargets: [],
            dependentTargets: [],
            affectedGlyphNames: new Set(
                sourceTargets.map((t) => t.glyphName).filter(Boolean)
            ),
            recomposeGlyphNames: new Set(),
            invalidateGlyphNames: new Set()
        });

    const srcNames = new Set(
        sourceTargets.map((t) => t.glyphName).filter((n): n is string => !!n)
    );
    const recompose = new Set<string>(),
        invalidate = new Set<string>();
    const visSet =
        scope === 'visible' && visibleGlyphNames
            ? new Set(visibleGlyphNames)
            : null;
    const wrap = <T>(fn: () => T): T =>
        suppressor?.runWithoutRecording
            ? suppressor.runWithoutRecording(fn)
            : fn();
    const geom =
        editKinds.has('outline') ||
        editKinds.has('anchor') ||
        editKinds.has('sidebearing') ||
        editKinds.has('component');
    const metrics =
        editKinds.has('sidebearing') ||
        editKinds.has('outline') ||
        editKinds.has('component');

    const topoV =
        typeof (fm as { topologyVersion?: unknown }).topologyVersion ===
        'number'
            ? (fm as { topologyVersion: number }).topologyVersion
            : -1;
    const ver =
        topoV >= 0
            ? topoV
            : typeof window !== 'undefined'
              ? (window.fontManager?.currentFont?.changeVersion ?? -1)
              : -1;
    const canCache = scope === 'visible' && !!visSet && ver >= 0 && geom;
    const key = canCache
        ? `${ver}\0${metrics ? '1' : '0'}\0${[...srcNames].sort().join(',')}\0${[...visSet!].sort().join(',')}`
        : '';
    const cached =
        canCache && visKey === key && visModel?.deref() === fm ? visRes : null;

    let prereq: Set<string>;
    if (cached) {
        for (const g of cached.inv) invalidate.add(g);
        prereq = cached.prereq;
    } else {
        if (geom && fm.collectComponentDependentGlyphs) {
            for (const g of wrap(() =>
                fm.collectComponentDependentGlyphs!(
                    srcNames,
                    visSet ? { retainGlyphNames: visSet } : {}
                )
            ))
                if (!srcNames.has(g)) invalidate.add(g);
        }
        prereq =
            visSet && metrics && fm.collectMetricsKeyPrerequisiteGlyphs
                ? wrap(() => fm.collectMetricsKeyPrerequisiteGlyphs!(visSet))
                : new Set<string>();
        if (canCache) {
            visKey = key;
            visModel = new WeakRef(fm);
            visRes = { inv: new Set(invalidate), prereq: new Set(prereq) };
        }
    }

    const allowed = visSet
        ? new Set([...srcNames, ...invalidate, ...visSet, ...prereq])
        : null;
    const layoutInv = new Set([...srcNames, ...invalidate, ...prereq]);
    const ctxs: SrcCtx[] = [],
        seenCtx = new Set<string>();
    const addCtx = (
        g: string | null | undefined,
        id: string | null | undefined
    ) => {
        if (!id) return;
        const k = getDrawingTouchKey(g ?? null, id) ?? `${g ?? ''}@@${id}`;
        if (seenCtx.has(k)) return;
        seenCtx.add(k);
        ctxs.push({
            glyphName: g,
            activeDrawingId: id,
            sourceDrawing: g
                ? (fm.findGlyph?.(g)?.findDrawingById?.(id) ?? null)
                : null
        });
    };
    for (const t of sourceTargets) addCtx(t.glyphName, t.layerId);
    if (!ctxs.length)
        ctxs.push({
            glyphName: sourceGlyphName,
            activeDrawingId,
            sourceDrawing:
                sourceGlyphName && activeDrawingId
                    ? (fm
                          .findGlyph?.(sourceGlyphName)
                          ?.findDrawingById?.(activeDrawingId) ?? null)
                    : null
        });

    if (geom && fm.rebuildAutomaticCompositesForGlyphs) {
        const sc = ctxs.length === 1 ? ctxs[0] : null;
        for (const g of wrap(() => {
            if (layoutInv.size) fm.invalidateLayoutCachesForGlyphs?.(layoutInv);
            return fm.rebuildAutomaticCompositesForGlyphs!(srcNames, {
                ...(allowed ? { allowedGlyphNames: allowed } : {}),
                ...(preserveGlyphNames ? { preserveGlyphNames } : {}),
                ...(sc?.activeDrawingId && sc.glyphName
                    ? {
                          preferredDrawingId: sc.activeDrawingId,
                          preferredSourceGlyphName: sc.glyphName
                      }
                    : {})
            });
        }))
            recompose.add(g);
    }
    if (metrics && fm.recomputeMetricsKeys) {
        for (const g of wrap(() =>
            fm.recomputeMetricsKeys!(srcNames, {
                ...(allowed ? { allowedGlyphNames: allowed } : {}),
                ...(preserveGlyphNames ? { preserveGlyphNames } : {}),
                skipInitialAutomaticCompositeRebuild: true
            })
        ))
            recompose.add(g);
    }
    if (scope === 'all' && metrics && fm.collectMetricsKeyDependentGlyphs) {
        for (const g of fm.collectMetricsKeyDependentGlyphs(srcNames))
            if (!preserveGlyphNames?.has(g)) recompose.add(g);
    }
    if (
        scope === 'all' &&
        (geom || [...recompose].some((g) => !srcNames.has(g)))
    ) {
        const cands = new Set([...invalidate, ...recompose]);
        if (fm.collectComponentDependentGlyphs) {
            const seeds = [
                ...(geom ? [] : srcNames),
                ...[...recompose].filter(
                    (g) => !srcNames.has(g) && !invalidate.has(g)
                )
            ];
            if (seeds.length)
                for (const g of fm.collectComponentDependentGlyphs(seeds))
                    if (!srcNames.has(g)) {
                        cands.add(g);
                        invalidate.add(g);
                    }
        }
        for (const g of cands) {
            if (preserveGlyphNames?.has(g)) continue;
            if (
                ctxs.some((c) =>
                    resolveDep(
                        fm,
                        g,
                        c.activeDrawingId,
                        c.sourceDrawing
                    )?.isAutomaticAlignedDrawing?.()
                )
            )
                recompose.add(g);
        }
    }

    const recomposeTargets = buildTargets(fm, recompose, srcNames, ctxs);
    const invalidateTargets = buildTargets(
        fm,
        [...invalidate].filter((g) => !recompose.has(g)),
        srcNames,
        ctxs
    );
    const dependentTargets = normalizeWorkerReplayTargets([
        ...recomposeTargets,
        ...invalidateTargets
    ]);
    return fin({
        allTargets: normalizeWorkerReplayTargets([
            ...sourceTargets,
            ...dependentTargets
        ]),
        recomposeTargets,
        invalidateTargets,
        dependentTargets,
        affectedGlyphNames: new Set([...srcNames, ...recompose, ...invalidate]),
        recomposeGlyphNames: recompose,
        invalidateGlyphNames: invalidate
    });
}

export function deriveEditKindsFromDrag(
    dragType: string | null,
    hasGeom: boolean,
    hasAnchors: boolean,
    hasComps: boolean
): Set<RecompositionEditKind> {
    const k = new Set<RecompositionEditKind>();
    if (dragType === 'anchor') k.add('anchor');
    else if (dragType === 'component') k.add('component');
    else if (dragType === 'sidebearing') k.add('sidebearing');
    else if (dragType === 'transform') {
        if (hasGeom) k.add('outline');
        if (hasAnchors) k.add('anchor');
        if (hasComps) k.add('component');
    } else k.add('outline');
    if (!k.size) k.add('outline');
    return k;
}

export function resolveDrawingSyncTargetsFromClosure(
    closure: RecompositionClosure,
    sourceTargets: WorkerReplayTarget[],
    prev: WorkerReplayTarget[] = []
) {
    const src = normalizeWorkerReplayTargets(sourceTargets);
    return {
        changedDrawingTargets: normalizeWorkerReplayTargets([
            ...src,
            ...prev,
            ...closure.recomposeTargets
        ]),
        workerReplayTargets: normalizeWorkerReplayTargets([
            ...prev,
            ...(closure.allTargets.length ? closure.allTargets : src)
        ])
    };
}

export function listAutomaticLigatureGlyphNames(
    fm:
        | {
              glyphs?: ReadonlyArray<{
                  name?: unknown;
                  drawings?: ReadonlyArray<{
                      is_background?: unknown;
                      isAutomaticAlignedDrawing?: () => boolean;
                      components?: ReadonlyArray<unknown>;
                  }>;
              }>;
          }
        | null
        | undefined
): string[] {
    const out: string[] = [];
    for (const g of fm?.glyphs ?? []) {
        if (
            typeof g?.name === 'string' &&
            g.name &&
            (g.drawings ?? []).some(
                (d) =>
                    !d?.is_background &&
                    d?.isAutomaticAlignedDrawing?.() &&
                    (d?.components?.length ?? 0) >= 2
            )
        )
            out.push(g.name);
    }
    return out;
}
