import type { Babelfont } from '../babelfont';
import {
    buildGlyphPathFromNodes,
    normalizeAffineTransform,
    setGlyphStandInContours,
    transformPointWithAffine
} from '../glyph-path-geometry';
import { getPathFillOpacity } from '../path-fill-opacity-pref';
import {
    getRustDocGlyphRevision,
    getRustDocHandle,
    getRustDocMetaRevision,
    getRustDocRevision
} from '../rust-doc-store';
import APP_SETTINGS from '../settings';
import type { GlyphDrawing } from './composition-planner';
import { ccmpDecomposition } from './ccmp-shells';

const PLACEHOLDER_FILL = '188, 188, 188';
const PLACEHOLDER_STROKE = '72, 72, 72';
const PLACEHOLDER_STROKE_HOVER = '40, 40, 40';

const MAX_PLACEHOLDER_DRAWINGS = 256;
const MAX_PLACEHOLDER_HINTED = 512;

const drawings = new Map<string, GlyphDrawing>();
const hinted = new Set<string>();
const pending = new Set<string>();
let lookupTimer: ReturnType<typeof setTimeout> | null = null;

function setBoundedDrawing(name: string, drawing: GlyphDrawing): void {
    if (drawings.has(name)) drawings.delete(name);
    drawings.set(name, drawing);
    while (drawings.size > MAX_PLACEHOLDER_DRAWINGS) {
        const oldest = drawings.keys().next().value;
        if (oldest === undefined) break;
        drawings.delete(oldest);
        revisionCache?.glyphs.delete(oldest);
    }
}

function addBoundedHinted(name: string): void {
    if (hinted.has(name)) hinted.delete(name);
    hinted.add(name);
    while (hinted.size > MAX_PLACEHOLDER_HINTED) {
        const oldest = hinted.values().next().value;
        if (oldest === undefined) break;
        hinted.delete(oldest);
    }
}

export function clearPlaceholderOutlineCaches(): void {
    drawings.clear();
    hinted.clear();
    pending.clear();
    revisionCache = null;
    if (lookupTimer !== null) {
        clearTimeout(lookupTimer);
        lookupTimer = null;
    }
}

if (
    typeof window !== 'undefined' &&
    typeof window.addEventListener === 'function'
) {
    window.addEventListener('fontLoaded', clearPlaceholderOutlineCaches);
}

type GlyphPlaceholderStatus = {
    exists: boolean;
    hasPathInk: boolean;
    isComposed: boolean;
    components: PlaceholderComponentRef[];
    codepoint: number | null;
    needsPlaceholder: boolean;
    /** Whether the font’s features decided `needsPlaceholder`. */
    readsFeatures: boolean;
};

type CachedGlyphPlaceholderStatus = {
    status: GlyphPlaceholderStatus;
    /** 0 when the document has no such glyph. */
    glyphRevision: number;
    /** The document revision at which the status was last known to hold. */
    docRevision: number;
};

type PlaceholderRevisionCache = {
    docHandle: number;
    docRevision: number;
    metaRevision: number;
    stationId: string;
    ccmpDecomp: Map<string, string[]> | null;
    glyphs: Map<string, CachedGlyphPlaceholderStatus>;
};

let revisionCache: PlaceholderRevisionCache | null = null;

function currentSelectedStationId(): string {
    return (
        (
            window as Window & {
                glyphCanvas?: {
                    textRunEditor?: { selectedStationId?: string | null };
                };
            }
        ).glyphCanvas?.textRunEditor?.selectedStationId || ''
    );
}

/**
 * Cache for Rust-doc-backed fonts. A status holds until its glyph is written
 * to, or for one that read the features, until the font’s metadata is. A new
 * document handle or selected station drops them all.
 * Returns null for non-Rust mock models (e.g. Jest unit tests) so in-place
 * mock mutations are always observed immediately.
 */
function getPlaceholderRevisionCache(): PlaceholderRevisionCache | null {
    const model = fontModel() as
        (FontModel & { toJSON?: () => unknown }) | null;
    if (!model) {
        return null;
    }
    const rawFont = typeof model.toJSON === 'function' ? model.toJSON() : model;
    const docHandle = getRustDocHandle(rawFont);
    if (docHandle === null) {
        return null;
    }
    const docRevision = getRustDocRevision(docHandle);
    if (docRevision === 0) {
        return null;
    }
    const stationId = currentSelectedStationId();
    if (
        revisionCache &&
        revisionCache.docHandle === docHandle &&
        revisionCache.stationId === stationId
    ) {
        if (revisionCache.docRevision !== docRevision) {
            revisionCache.docRevision = docRevision;
            const metaRevision = getRustDocMetaRevision(docHandle);
            if (revisionCache.metaRevision !== metaRevision) {
                revisionCache.metaRevision = metaRevision;
                revisionCache.ccmpDecomp = null;
                for (const [name, { status }] of revisionCache.glyphs) {
                    if (status.readsFeatures) {
                        revisionCache.glyphs.delete(name);
                    }
                }
            }
        }
        return revisionCache;
    }
    revisionCache = {
        docHandle,
        docRevision,
        metaRevision: getRustDocMetaRevision(docHandle),
        stationId,
        ccmpDecomp: null,
        glyphs: new Map()
    };
    return revisionCache;
}

function getCachedCcmpDecomposition(
    cache: PlaceholderRevisionCache | null
): Map<string, string[]> {
    if (cache) {
        if (!cache.ccmpDecomp) {
            const model = fontModel() as
                (FontModel & { toJSON?: () => unknown }) | null;
            const rawFont =
                typeof model?.toJSON === 'function' ? model.toJSON() : model;
            const features =
                rawFont && typeof rawFont === 'object'
                    ? (
                          rawFont as {
                              features?: Parameters<
                                  typeof ccmpDecomposition
                              >[0];
                          }
                      ).features
                    : model?.features;
            cache.ccmpDecomp = ccmpDecomposition(features);
        }
        return cache.ccmpDecomp;
    }
    return ccmpDecomposition(fontModel()?.features);
}

function getGlyphPlaceholderStatus(
    name: string,
    cache: PlaceholderRevisionCache
): GlyphPlaceholderStatus {
    const cached = cache.glyphs.get(name);
    if (cached?.docRevision === cache.docRevision) {
        return cached.status;
    }
    const glyphRevision = getRustDocGlyphRevision(cache.docHandle, name);
    if (glyphRevision !== 0 && cached?.glyphRevision === glyphRevision) {
        cached.docRevision = cache.docRevision;
        return cached.status;
    }
    const status = readGlyphPlaceholderStatus(name, cache);
    cache.glyphs.set(name, {
        status,
        glyphRevision,
        docRevision: cache.docRevision
    });
    return status;
}

function readGlyphPlaceholderStatus(
    name: string,
    cache: PlaceholderRevisionCache
): GlyphPlaceholderStatus {
    const glyph = fontModel()?.findGlyph?.(name);
    if (!glyph) {
        return {
            exists: false,
            hasPathInk: false,
            isComposed: false,
            components: [],
            codepoint: null,
            needsPlaceholder: false,
            readsFeatures: false
        };
    }
    const layers = glyph.drawings || [];
    let activeDrawing: FontDrawing | null = null;
    if (layers.length) {
        if (cache.stationId) {
            activeDrawing =
                layers.find(
                    (drawing) =>
                        isStationDrawing(drawing) &&
                        drawing.station?.master === cache.stationId
                ) || null;
        }
        if (!activeDrawing) {
            activeDrawing = layers.find(isStationDrawing) || layers[0] || null;
        }
    }
    const hasPathInk = drawingHasPathNodes(activeDrawing);
    if (hasPathInk) {
        return {
            exists: true,
            hasPathInk: true,
            isComposed: true,
            components: [],
            codepoint: null,
            needsPlaceholder: false,
            readsFeatures: false
        };
    }
    const components: PlaceholderComponentRef[] = (
        activeDrawing?.components || []
    )
        .filter((component) => component.reference)
        .map((component) => ({
            name: component.reference as string,
            transform: normalizeAffineTransform(component.transform),
            automatic: componentIsAutomatic(component)
        }));
    const stations = layers.filter(isStationDrawing);
    const stationSet = stations.length ? stations : layers;
    const isComposed = stationSet.some(
        (drawing) =>
            drawingHasPathNodes(drawing) || drawingHasComponents(drawing)
    );
    const cp = glyph.codepoints?.[0];
    const codepoint = typeof cp === 'number' ? cp : null;
    const readsFeatures = !isComposed && !drawings.get(name)?.paths?.length;
    const ccmpParts = readsFeatures
        ? getCachedCcmpDecomposition(cache).get(name)
        : undefined;
    const hasCcmpParts = Boolean(ccmpParts && ccmpParts.length > 1);
    const needsPlaceholder =
        components.length > 0 ||
        hasCcmpParts ||
        (!isComposed &&
            (Boolean(drawings.get(name)?.paths?.length) ||
                (codepoint !== null && isDrawableCodepoint(codepoint))));
    return {
        exists: true,
        hasPathInk: false,
        isComposed,
        components,
        codepoint,
        needsPlaceholder,
        readsFeatures
    };
}

/**
 * Fast O(1) check used by the canvas renderer to skip placeholder work
 * (and ctx.save/translate/restore) for glyphs that already have ink or
 * non-drawable whitespace.
 */
export function glyphMayNeedPlaceholder(name: string): boolean {
    if (!name || name === '.notdef') {
        return false;
    }
    const cache = getPlaceholderRevisionCache();
    if (!cache) {
        return true;
    }
    return getGlyphPlaceholderStatus(name, cache).needsPlaceholder;
}

type FontModel = {
    upm?: number;
    features?: Parameters<typeof ccmpDecomposition>[0];
    findGlyph?: (name: string) =>
        | {
              codepoints?: number[];
              findDrawingByStationId?: (
                  stationId: string
              ) => FontDrawing | null;
              drawings?: FontDrawing[];
          }
        | null
        | undefined;
};

type FontDrawing = {
    station?: { type?: string; master?: string };
    paths?: Array<{ nodes?: Array<{ x: number }> }>;
    anchors?: Array<{ name?: string; x?: number; y?: number }>;
    components?: Array<{
        reference?: string;
        automaticAlignment?: boolean;
        format_specific?: Record<string, number | undefined>;
        transform?:
            | Babelfont.DecomposedAffine
            | [number, number, number, number, number, number];
    }>;
};

const GLYPHS_ALIGNMENT_KEY = 'com.schriftgestalt.Glyphs.alignment';

export type PlaceholderContour = {
    nodes: Babelfont.Node[];
    closed: boolean;
};

export type PlaceholderComponentRef = {
    name: string;
    transform: [number, number, number, number, number, number];
    automatic: boolean;
};

export type PlaceholderEmphasis = 'rest' | 'hover' | 'active';
export type PlaceholderAppearance = 'edit' | 'text';

type PlaceholderPaintOptions = {
    depth?: number;
    emphasis?: PlaceholderEmphasis;
    appearance?: PlaceholderAppearance;
    token?: boolean;
    muted?: boolean;
    paintDecomposed?: (parts: string[]) => boolean;
};

function fontModel(): FontModel | null {
    return (
        (window as Window & { currentFontModel?: FontModel })
            .currentFontModel || null
    );
}

function fontUpm(): number {
    const upm = fontModel()?.upm;
    return upm && upm > 0 ? upm : 1000;
}

function glyphDrawings(name: string): FontDrawing[] {
    return fontModel()?.findGlyph?.(name)?.drawings || [];
}

function isStationDrawing(drawing: FontDrawing): boolean {
    return drawing.station?.type === 'DefaultForMaster';
}

/**
 * The drawing for the selected station, else the first station drawing.
 * `layers[0]` is only a fallback: Glyphs sources often list an associated
 * or free drawing before the station drawing, and that drawing can be empty.
 */
function glyphDrawing(name: string): FontDrawing | null {
    const layers = glyphDrawings(name);
    if (!layers.length) {
        return null;
    }
    const stationId = (
        window as Window & {
            glyphCanvas?: {
                textRunEditor?: { selectedStationId?: string | null };
            };
        }
    ).glyphCanvas?.textRunEditor?.selectedStationId;
    if (stationId) {
        const selected = layers.find(
            (drawing) =>
                isStationDrawing(drawing) &&
                drawing.station?.master === stationId
        );
        if (selected) {
            return selected;
        }
    }
    return layers.find(isStationDrawing) || layers[0] || null;
}

function drawingHasPathNodes(drawing: FontDrawing | null | undefined): boolean {
    return (drawing?.paths || []).some((path) => (path.nodes?.length || 0) > 0);
}

function drawingHasComponents(
    drawing: FontDrawing | null | undefined
): boolean {
    return (drawing?.components || []).some((component) => component.reference);
}

function stationDrawings(name: string): FontDrawing[] {
    const layers = glyphDrawings(name);
    const stations = layers.filter(isStationDrawing);
    return stations.length ? stations : layers;
}

/**
 * True when any station drawing already has outlines or components.
 * Component names are not compared with a recipe: any reference counts.
 */
function glyphIsComposed(name: string): boolean {
    return stationDrawings(name).some(
        (drawing) =>
            drawingHasPathNodes(drawing) || drawingHasComponents(drawing)
    );
}

function glyphHasPathInk(name: string): boolean {
    return drawingHasPathNodes(glyphDrawing(name));
}

function codepointOf(name: string): number | null {
    const codepoint = fontModel()?.findGlyph?.(name)?.codepoints?.[0];
    return typeof codepoint === 'number' ? codepoint : null;
}

function isDrawableCodepoint(codepoint: number): boolean {
    if (
        codepoint <= 32 ||
        codepoint === 0x7f ||
        codepoint === 0xa0 ||
        codepoint === 0xfeff
    ) {
        return false;
    }
    if (codepoint >= 0x2000 && codepoint <= 0x200f) {
        return false;
    }
    if (codepoint >= 0x2028 && codepoint <= 0x202f) {
        return false;
    }
    return true;
}

function componentIsAutomatic(component: {
    automaticAlignment?: boolean;
    format_specific?: Record<string, number | undefined>;
}): boolean {
    if (component.automaticAlignment === true) {
        return true;
    }
    return component.format_specific?.[GLYPHS_ALIGNMENT_KEY] === 1;
}

function modelComponents(name: string): PlaceholderComponentRef[] {
    const drawing = glyphDrawing(name);
    const components = drawing?.components || [];
    return components
        .filter((component) => component.reference)
        .map((component) => ({
            name: component.reference as string,
            transform: normalizeAffineTransform(component.transform),
            automatic: componentIsAutomatic(component)
        }));
}

function transformContourNodes(
    nodes: Babelfont.Node[],
    affine: [number, number, number, number, number, number]
): Babelfont.Node[] {
    return nodes.map((node) => {
        const point = transformPointWithAffine(affine, node.x, node.y);
        return { ...node, x: point.x, y: point.y };
    });
}

function scaledDrawingContours(name: string): PlaceholderContour[] {
    const drawing = drawings.get(name);
    if (!drawing?.paths?.length) {
        return [];
    }
    const upm = fontUpm();
    const scale = upm / (drawing.upm || upm || 1000);
    const contours: PlaceholderContour[] = [];
    for (const path of drawing.paths) {
        if (!path.nodes?.length) {
            continue;
        }
        contours.push({
            closed: path.closed !== false,
            nodes: path.nodes.map((node) => ({
                x: node.x * scale,
                y: node.y * scale,
                nodetype: node.nodetype as Babelfont.NodeType,
                ...(node.smooth ? { smooth: true } : {})
            }))
        });
    }
    return contours;
}

/**
 * Outlines for a referenced glyph that has no real path ink.
 * Nested component transforms are baked in. Empty when the glyph
 * has real outlines, or no vector sample is loaded yet.
 */
export function placeholderContoursForReference(
    name: string,
    depth = 0
): PlaceholderContour[] {
    if (!name || name === '.notdef' || depth > 5) {
        return [];
    }
    if (!fontModel()?.findGlyph?.(name) || glyphHasPathInk(name)) {
        return [];
    }
    queuePlaceholderNames([name]);
    const components = modelComponents(name);
    if (components.length) {
        const contours: PlaceholderContour[] = [];
        for (const component of components) {
            const children = placeholderContoursForReference(
                component.name,
                depth + 1
            );
            for (const child of children) {
                contours.push({
                    closed: child.closed,
                    nodes: transformContourNodes(
                        child.nodes,
                        component.transform
                    )
                });
            }
        }
        return contours;
    }
    if (glyphIsComposed(name)) {
        return [];
    }
    return scaledDrawingContours(name);
}

/** Top-level components of a glyph that itself has no path ink. */
export function placeholderComponentRefs(
    name: string
): PlaceholderComponentRef[] {
    if (!name || name === '.notdef' || glyphHasPathInk(name)) {
        return [];
    }
    return modelComponents(name);
}

/** Keep sample drawings for overlay. They are not written onto the glyph. */
export function rememberPlaceholderDrawing(
    name: string,
    drawing: GlyphDrawing | null | undefined
): void {
    if (!name || !drawing) {
        return;
    }
    addBoundedHinted(name);
    if (drawing.paths?.length) {
        setBoundedDrawing(name, drawing);
        revisionCache?.glyphs.delete(name);
    }
}

export function queuePlaceholderNames(names: readonly string[]): void {
    let added = false;
    for (const name of names) {
        if (
            !name ||
            name === '.notdef' ||
            drawings.has(name) ||
            hinted.has(name) ||
            pending.has(name)
        ) {
            continue;
        }
        pending.add(name);
        added = true;
    }
    if (!added) {
        return;
    }
    if (lookupTimer !== null) {
        clearTimeout(lookupTimer);
    }
    lookupTimer = setTimeout(() => {
        lookupTimer = null;
        void flushPlaceholderLookups();
    }, 40);
}

async function flushPlaceholderLookups(): Promise<void> {
    const names = [...pending];
    pending.clear();
    if (!names.length) {
        return;
    }
    const queryNames = new Set<string>(names);
    const fallbackByName = new Map<string, string>();
    const model = fontModel();
    for (const name of names) {
        const cps = model?.findGlyph?.(name)?.codepoints;
        if (cps && cps.length === 1) {
            const cp = cps[0];
            const token =
                cp <= 0xffff
                    ? `uni${cp.toString(16).toUpperCase().padStart(4, '0')}`
                    : `u${cp.toString(16).toUpperCase()}`;
            if (!queryNames.has(token)) {
                queryNames.add(token);
            }
            fallbackByName.set(name, token);
        }
    }
    let found: Record<string, GlyphDrawing> = {};
    try {
        const { skillManager } = await import('./skill-manager');
        found = await skillManager.drawings([...queryNames]);
    } catch {
        found = {};
    }
    for (const name of names) {
        addBoundedHinted(name);
        const direct = found[name];
        if (direct) {
            rememberPlaceholderDrawing(name, direct);
        } else {
            const token = fallbackByName.get(name);
            if (token && found[token]) {
                rememberPlaceholderDrawing(name, found[token]);
            }
        }
    }
    (
        window as Window & { glyphCanvas?: { render?: () => void } }
    ).glyphCanvas?.render?.();
    window.dispatchEvent(new CustomEvent('placeholderOutlinesReady'));
}

/** Horizontal center for an empty overview tile, in font units. */
export function placeholderCenteringX(name: string, width: number): number {
    let minX = Infinity;
    let maxX = -Infinity;
    for (const contour of placeholderContoursForReference(name)) {
        for (const node of contour.nodes) {
            minX = Math.min(minX, node.x);
            maxX = Math.max(maxX, node.x);
        }
    }
    if (Number.isFinite(minX) && maxX > minX) {
        return (minX + maxX) / 2;
    }
    return width > 0 ? width / 2 : 0;
}

/** ccmp pieces to draw when this glyph has no sample outline of its own. */
export function placeholderCcmpParts(name: string): string[] {
    const cache = getPlaceholderRevisionCache();
    if (cache) {
        const status = getGlyphPlaceholderStatus(name, cache);
        if (status.isComposed || drawings.get(name)?.paths?.length) {
            return [];
        }
        const parts = getCachedCcmpDecomposition(cache).get(name);
        return parts && parts.length >= 2 ? parts : [];
    }
    if (glyphIsComposed(name) || drawings.get(name)?.paths?.length) {
        return [];
    }
    const parts = ccmpDecomposition(fontModel()?.features).get(name);
    if (!parts || parts.length < 2) {
        return [];
    }
    return parts;
}

/** Screen-pixel size in the context's current font space. */
function screenPixel(ctx: CanvasRenderingContext2D): number {
    const transform = ctx.getTransform();
    const scale = Math.hypot(transform.a, transform.b);
    return scale > 0 ? 1 / scale : 1;
}

/** Outline dash in the context's current user space, so every element matches. */
export function placeholderOutlineDash(
    ctx: CanvasRenderingContext2D
): number[] {
    const pixel = screenPixel(ctx);
    const dash = APP_SETTINGS.OUTLINE_EDITOR.SUBTRACTION_OUTLINE_DASH;
    return [dash[0] * pixel, dash[1] * pixel];
}

function placeholderFillAlpha(emphasis: PlaceholderEmphasis): number {
    const slider = getPathFillOpacity();
    if (emphasis === 'active') {
        return Math.min(0.12, slider + 0.04);
    }
    if (emphasis === 'hover') {
        return Math.min(0.12, slider * 2 + 0.02);
    }
    return slider;
}

function themeIsDark(): boolean {
    return document.documentElement.getAttribute('data-theme') !== 'light';
}

function shiftChannel(value: number, lighten: boolean): number {
    if (lighten) {
        return Math.round(value + (255 - value) * 0.4);
    }
    return Math.round(value * 0.6);
}

function applyPlaceholderInk(
    ctx: CanvasRenderingContext2D,
    emphasis: PlaceholderEmphasis,
    appearance: PlaceholderAppearance,
    token: boolean,
    muted: boolean
): void {
    const pixel = screenPixel(ctx);
    const strokePx =
        emphasis === 'active'
            ? 2
            : APP_SETTINGS.OUTLINE_EDITOR.OUTLINE_STROKE_WIDTH;
    const isDark = themeIsDark();
    if (appearance === 'text') {
        const fill = isDark ? [150, 150, 150] : [176, 176, 176];
        const shifted = token
            ? fill.map((channel) => shiftChannel(channel, !isDark))
            : fill;
        ctx.fillStyle = `rgba(${shifted[0]}, ${shifted[1]}, ${shifted[2]}, ${muted ? 0.4 : 1})`;
        ctx.strokeStyle = isDark
            ? 'rgba(255, 255, 255, 1)'
            : 'rgba(0, 0, 0, 1)';
    } else {
        const stroke =
            emphasis === 'hover'
                ? isDark
                    ? '255, 255, 255'
                    : PLACEHOLDER_STROKE_HOVER
                : isDark
                  ? '230, 230, 230'
                  : PLACEHOLDER_STROKE;
        const strokeAlpha = emphasis === 'rest' ? 0.85 : 1;
        ctx.fillStyle = `rgba(${isDark ? '210, 210, 210' : PLACEHOLDER_FILL}, ${placeholderFillAlpha(emphasis)})`;
        ctx.strokeStyle = `rgba(${stroke}, ${strokeAlpha})`;
    }
    ctx.lineWidth = strokePx * pixel;
    ctx.setLineDash(placeholderOutlineDash(ctx));
    ctx.lineJoin = 'round';
    ctx.lineCap = 'butt';
}

function paintLeaf(
    ctx: CanvasRenderingContext2D,
    name: string,
    emphasis: PlaceholderEmphasis,
    appearance: PlaceholderAppearance,
    token: boolean,
    muted: boolean
): void {
    const drawing = drawings.get(name);
    const upm = fontUpm();
    ctx.save();
    if (drawing?.paths?.length) {
        const scale = upm / (drawing.upm || upm || 1000);
        ctx.scale(scale, scale);
        // One compound path so reversed counters punch under the nonzero rule.
        const built = new Path2D();
        let hasContour = false;
        for (const path of drawing.paths) {
            if (!path.nodes?.length) {
                continue;
            }
            buildGlyphPathFromNodes(path.nodes as Babelfont.Node[], built);
            if (path.closed !== false) {
                built.closePath();
            }
            hasContour = true;
        }
        if (hasContour) {
            applyPlaceholderInk(ctx, emphasis, appearance, token, muted);
            ctx.fill(built, 'nonzero');
            ctx.stroke(built);
        }
        ctx.restore();
        return;
    }
    const codepoint = codepointOf(name);
    if (
        codepoint === null ||
        !isDrawableCodepoint(codepoint) ||
        !hinted.has(name)
    ) {
        ctx.restore();
        return;
    }
    ctx.scale(1, -1);
    applyPlaceholderInk(ctx, emphasis, appearance, token, muted);
    ctx.font = `${upm}px ui-sans-serif, system-ui, sans-serif`;
    ctx.textBaseline = 'alphabetic';
    const markAnchor = (glyphDrawing(name)?.anchors || []).find((anchor) =>
        anchor.name?.startsWith('_')
    );
    const text = String.fromCodePoint(codepoint);
    if (markAnchor && Number.isFinite(markAnchor.x)) {
        ctx.textAlign = 'center';
        ctx.fillText(text, markAnchor.x || 0, 0);
        ctx.strokeText(text, markAnchor.x || 0, 0);
    } else {
        ctx.fillText(text, 0, 0);
        ctx.strokeText(text, 0, 0);
    }
    ctx.restore();
}

function resolvePlaceholderGlyphState(
    name: string,
    depth: number
): { components: PlaceholderComponentRef[]; isComposed: boolean } | null {
    if (!name || name === '.notdef' || depth > 5) {
        return null;
    }
    const cache = getPlaceholderRevisionCache();
    if (cache) {
        const status = getGlyphPlaceholderStatus(name, cache);
        if (!status.exists || status.hasPathInk || !status.needsPlaceholder) {
            return null;
        }
        return { components: status.components, isComposed: status.isComposed };
    }
    if (!fontModel()?.findGlyph?.(name) || glyphHasPathInk(name)) {
        return null;
    }
    return {
        components: modelComponents(name),
        isComposed: glyphIsComposed(name)
    };
}

/** Faint sample outline or CSS character. Nothing here is part of the font. */
export function paintPlaceholderGlyph(
    ctx: CanvasRenderingContext2D,
    name: string,
    options: PlaceholderPaintOptions = {}
): void {
    const depth = options.depth ?? 0;
    const resolved = resolvePlaceholderGlyphState(name, depth);
    if (!resolved) {
        return;
    }
    const { components, isComposed } = resolved;
    queuePlaceholderNames([name]);
    const appearance = options.appearance ?? 'edit';
    const emphasis = options.emphasis ?? 'rest';
    const token = options.token === true;
    const muted = options.muted === true;
    // Text mode paints a composite with the same dashed sample as a leaf.
    // Edit mode draws those components through the component pipeline.
    if (components.length) {
        if (appearance !== 'text') {
            return;
        }
        for (const component of components) {
            ctx.save();
            ctx.transform(
                component.transform[0],
                component.transform[1],
                component.transform[2],
                component.transform[3],
                component.transform[4],
                component.transform[5]
            );
            paintPlaceholderGlyph(ctx, component.name, {
                ...options,
                depth: depth + 1
            });
            ctx.restore();
        }
        return;
    }
    if (depth === 0) {
        const parts = placeholderCcmpParts(name);
        if (parts.length > 1 && options.paintDecomposed?.(parts)) {
            return;
        }
    }
    if (isComposed) {
        return;
    }
    paintLeaf(ctx, name, emphasis, appearance, token, muted);
}

/**
 * Sample outline in font units, with component transforms included.
 * Null when this glyph has real ink, or no vector sample is loaded yet.
 */
export function buildPlaceholderPath(name: string, depth = 0): Path2D | null {
    const resolved = resolvePlaceholderGlyphState(name, depth);
    if (!resolved) {
        return null;
    }
    const { components, isComposed } = resolved;
    if (components.length) {
        const built = new Path2D();
        let hasChild = false;
        for (const component of components) {
            const child = buildPlaceholderPath(component.name, depth + 1);
            if (!child) {
                continue;
            }
            const transform = component.transform;
            built.addPath(
                child,
                new DOMMatrix([
                    transform[0],
                    transform[1],
                    transform[2],
                    transform[3],
                    transform[4],
                    transform[5]
                ])
            );
            hasChild = true;
        }
        return hasChild ? built : null;
    }
    if (isComposed) {
        return null;
    }
    const drawing = drawings.get(name);
    if (!drawing?.paths?.length) {
        return null;
    }
    const upm = fontUpm();
    const scale = upm / (drawing.upm || upm || 1000);
    const built = new Path2D();
    let hasContour = false;
    for (const path of drawing.paths) {
        if (!path.nodes?.length) {
            continue;
        }
        const contour = new Path2D();
        buildGlyphPathFromNodes(path.nodes as Babelfont.Node[], contour);
        if (path.closed !== false) {
            contour.closePath();
        }
        built.addPath(contour, new DOMMatrix([scale, 0, 0, scale, 0, 0]));
        hasContour = true;
    }
    return hasContour ? built : null;
}

/** True when a vector sample outline can be hit, including ccmp pieces. */
export function placeholderHasVectorOutline(name: string, depth = 0): boolean {
    if (!name || name === '.notdef' || depth > 5) {
        return false;
    }
    const cache = getPlaceholderRevisionCache();
    if (cache) {
        const status = getGlyphPlaceholderStatus(name, cache);
        if (!status.exists || status.hasPathInk || !status.needsPlaceholder) {
            return false;
        }
    }
    if (buildPlaceholderPath(name)) {
        return true;
    }
    return placeholderCcmpParts(name).some(
        (part) => part !== name && placeholderHasVectorOutline(part, depth + 1)
    );
}

setGlyphStandInContours(placeholderContoursForReference);
