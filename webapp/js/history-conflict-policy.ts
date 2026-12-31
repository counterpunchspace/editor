import { PEN_POINTS_KEY } from './path-stroke';
import {
    isKeyOfPlace,
    isPenPointAt,
    penPointKeys,
    penPointKeyWith
} from './pen-point-keys';
import { isRecord as isPlainRecord } from './type-guards';
import {
    getPathSegments,
    historyReplayValue,
    joinPathWithGlyphSeparator,
    normalizeGlyphRenames,
    type ChangeLogEntry,
    type GlyphRename
} from './change-log';

export function historyPathSegments(path: string): string[] {
    return getPathSegments(path)
        .map((segment) => String(segment))
        .filter((segment) => segment !== '');
}

const DRAWING_GEOMETRY_STORAGE_AREAS = new Set([
    'nodePositionsById',
    'shapeDataById',
    'geometryTopology'
]);

const DRAWING_ALL_GEOMETRY_AREAS = new Set([
    'shapes',
    'nodePositionsById',
    'shapeDataById',
    'geometryTopology'
]);

function keyedCollectionPathsOverlap(
    leftArea: string,
    rightArea: string,
    leftSub: string | undefined,
    rightSub: string | undefined,
    listKey: string,
    byIdKey: string,
    orderKey: string
): boolean {
    const isMember = (area: string) =>
        area === listKey || area === byIdKey || area === orderKey;
    if (!isMember(leftArea) || !isMember(rightArea)) return false;
    if (leftArea === orderKey || rightArea === orderKey) return true;
    if (leftArea !== rightArea) {
        // Cross-representation: list path vs *ById path.
        return true;
    }
    if (leftArea === listKey && leftSub !== undefined && rightSub !== undefined)
        return /^\d+$/.test(leftSub) !== /^\d+$/.test(rightSub);
    return false;
}

const isPlace = (segment: string): boolean => /^\d+$/.test(segment);

/** Whether segment `at` names a shape of a drawing, its node or pen point. */
const isShapeItemAt = (segments: string[], at: number): boolean =>
    segments[0] === 'glyphs' &&
    segments[4] === 'shapes' &&
    (at === 5 ||
        (at === 7 && segments[6] === 'nodes') ||
        isPenPointAt(segments, at));

/** Whether a path is that of a whole list of pen points. */
export const isPenPointList = (path: string): boolean => {
    const segments = historyPathSegments(path);
    return (
        segments[4] === 'shapes' &&
        segments.length > 6 &&
        segments[segments.length - 1] === PEN_POINTS_KEY
    );
};

export const isShapeItemPlace = (segments: string[], at: number): boolean =>
    isShapeItemAt(segments, at) && isPlace(segments[at]);

/** One path has the item’s place, the other its id: it may be the same. */
const mayNameSameShapeItem = (
    left: string[],
    right: string[],
    at: number
): boolean =>
    isShapeItemAt(left, at) &&
    isShapeItemAt(right, at) &&
    isPlace(left[at]) !== isPlace(right[at]);

/**
 * Two change paths touch the same data when one contains the other,
 * compared segment by segment: a glyph name is one segment even with dots,
 * so `adieresis` does not contain `adieresis.ss01`.
 *
 * Also detects cross-representation overlaps on the same `(glyph, drawing)`
 * or `features` container:
 * - `geometryTopology` overlaps any geometry key (`shapes`, `nodePositionsById`,
 *   `shapeDataById`, `geometryTopology`).
 * - `shapes` overlaps `nodePositionsById` / `shapeDataById` (while keeping
 *   same-representation disjoint paths like `nodePositionsById.<idA>` vs
 *   `nodePositionsById.<idB>` or `shapes.0` vs `shapes.1` disjoint).
 * - Under `anchors`/`guides` or `features.features`: `*Order` overlaps any
 *   key in that collection, cross-representation (`anchors` vs `anchorsById`,
 *   etc.) overlaps, and a numeric index overlaps a string id (while keeping
 *   same-representation distinct ids or distinct indices disjoint).
 */
export function historyPathSegmentsOverlap(
    leftSegments: string[],
    rightSegments: string[]
): boolean {
    if (!leftSegments.length || !rightSegments.length) return false;
    const shared = Math.min(leftSegments.length, rightSegments.length);
    let prefixMatches = true;
    for (let index = 0; index < shared; index += 1) {
        if (
            leftSegments[index] !== rightSegments[index] &&
            !mayNameSameShapeItem(leftSegments, rightSegments, index)
        ) {
            prefixMatches = false;
            break;
        }
    }
    if (prefixMatches) return true;
    if (
        leftSegments.length >= 5 &&
        rightSegments.length >= 5 &&
        leftSegments[0] === 'glyphs' &&
        rightSegments[0] === 'glyphs' &&
        leftSegments[1] === rightSegments[1] &&
        leftSegments[2] === 'layers' &&
        rightSegments[2] === 'layers' &&
        leftSegments[3] === rightSegments[3]
    ) {
        const leftArea = leftSegments[4];
        const rightArea = rightSegments[4];
        if (
            (leftArea === 'geometryTopology' &&
                DRAWING_ALL_GEOMETRY_AREAS.has(rightArea)) ||
            (rightArea === 'geometryTopology' &&
                DRAWING_ALL_GEOMETRY_AREAS.has(leftArea))
        )
            return true;
        if (
            (leftArea === 'shapes' &&
                DRAWING_GEOMETRY_STORAGE_AREAS.has(rightArea)) ||
            (rightArea === 'shapes' &&
                DRAWING_GEOMETRY_STORAGE_AREAS.has(leftArea))
        )
            return true;
        if (
            keyedCollectionPathsOverlap(
                leftArea,
                rightArea,
                leftSegments[5],
                rightSegments[5],
                'anchors',
                'anchorsById',
                'anchorOrder'
            ) ||
            keyedCollectionPathsOverlap(
                leftArea,
                rightArea,
                leftSegments[5],
                rightSegments[5],
                'guides',
                'guidesById',
                'guideOrder'
            )
        )
            return true;
    }
    // `layerOrder` overlaps another `layerOrder` edit, a whole-`layers` list
    // write (length 3), or a numeric-indexed `layers.<digits>` path whose slot
    // shifts on reorder. Keyed-by-ID `layers.<drawingId>.*` entries live in a
    // Y.Map keyed by stable id, so `layerOrder` never shifts them; interpolating
    // drawing-set vs structural conflicts are guarded separately (with
    // background-drawing exclusion) by `_collaboratorDrawingSetTouches`.
    const layersOverlapLayerOrder = (segments: string[]): boolean =>
        segments[2] === 'layers' &&
        (segments.length === 3 || /^\d+$/.test(segments[3]));
    if (
        leftSegments.length >= 3 &&
        rightSegments.length >= 3 &&
        leftSegments[0] === 'glyphs' &&
        rightSegments[0] === 'glyphs' &&
        leftSegments[1] === rightSegments[1] &&
        ((leftSegments[2] === 'layerOrder' &&
            (rightSegments[2] === 'layerOrder' ||
                layersOverlapLayerOrder(rightSegments))) ||
            (rightSegments[2] === 'layerOrder' &&
                layersOverlapLayerOrder(leftSegments)))
    )
        return true;
    if (
        leftSegments.length >= 2 &&
        rightSegments.length >= 2 &&
        leftSegments[0] === 'features' &&
        rightSegments[0] === 'features' &&
        keyedCollectionPathsOverlap(
            leftSegments[1],
            rightSegments[1],
            leftSegments[2],
            rightSegments[2],
            'features',
            'featuresById',
            'featureOrder'
        )
    )
        return true;
    return false;
}

const INDEXED_COLLABORATOR_COLLECTION_KEYS = new Set([
    'shapes',
    'nodes',
    'anchors',
    'guides',
    'codepoints',
    'axes',
    'masters',
    'instances',
    'features',
    'custom_ot_values',
    'include_paths',
    'values',
    'map',
    'glyphOrder'
]);

/**
 * Adding or removing an element of an indexed array shifts every later index
 * in that collection. Record the collection path itself so an earlier local
 * history item indexed into the same array is not replayed onto a shifted slot.
 */
export function collaboratorTouchPathForEntry(entry: {
    op?: string;
    path?: string;
}): string {
    const path = String(entry.path || '');
    if (!path || (entry.op !== 'add' && entry.op !== 'remove')) return path;
    const segments = historyPathSegments(path);
    if (segments.length < 2) return path;
    const last = segments[segments.length - 1];
    const collection = segments[segments.length - 2];
    if (
        /^\d+$/.test(last) &&
        INDEXED_COLLABORATOR_COLLECTION_KEYS.has(collection)
    )
        return joinPathWithGlyphSeparator(segments.slice(0, -1));
    return path;
}

/**
 * Expand a change entry into all paths that guard undo/redo against later
 * conflicting edits: in addition to `collaboratorTouchPathForEntry` (which
 * widens indexed-array add/remove to the parent collection), a rename
 * (`glyphs.<old>:name` or `glyphRenames`) guards the glyph root under both
 * its old and new names so pre-rename edits cannot bypass the overlap check.
 */
export function conflictTouchPathsForEntry(entry: {
    op?: string;
    path?: string;
    newValue?: unknown;
    replayNewValue?: unknown;
    glyphRenames?: GlyphRename[];
}): string[] {
    const primary = collaboratorTouchPathForEntry(entry);
    const paths: string[] = primary ? [primary] : [];
    const segments = primary ? historyPathSegments(primary) : [];
    if (
        segments.length === 3 &&
        segments[0] === 'glyphs' &&
        segments[2] === 'name' &&
        segments[1]
    ) {
        paths.push(joinPathWithGlyphSeparator(['glyphs', segments[1]]));
        const targetName =
            typeof entry.newValue === 'string' && entry.newValue
                ? entry.newValue
                : typeof entry.replayNewValue === 'string' &&
                    entry.replayNewValue
                  ? entry.replayNewValue
                  : null;
        if (targetName && targetName !== segments[1])
            paths.push(joinPathWithGlyphSeparator(['glyphs', targetName]));
    }
    for (const rename of normalizeGlyphRenames(entry.glyphRenames)) {
        paths.push(joinPathWithGlyphSeparator(['glyphs', rename.oldName]));
        paths.push(joinPathWithGlyphSeparator(['glyphs', rename.newName]));
    }
    return paths;
}

/** `path` with the shapes and nodes it names by place named by their ids. */
export function nameShapeItemsByIds(
    path: string,
    itemIds: (string | null)[]
): string {
    const segments = historyPathSegments(path);
    let next = 0;
    return joinPathWithGlyphSeparator(
        segments.map((segment, at) =>
            isShapeItemPlace(segments, at)
                ? (itemIds[next++] ?? segment)
                : segment
        )
    );
}

type PathEntry = Parameters<typeof conflictTouchPathsForEntry>[0] & {
    itemIds?: (string | null)[];
};

/**
 * The keys that an entry’s write gave pen points of a node instead of others,
 * with the list they are in, named by ids.
 */
function movedPenPoints(entry: PathEntry): {
    list: string;
    moves: [string | null, string | null][];
} | null {
    const path = String(entry.path || '');
    if (!path.includes(PEN_POINTS_KEY)) return null;
    const { itemIds = [] } = entry;
    const [before, after] = (['undo', 'redo'] as const).map((direction) =>
        historyReplayValue(entry as ChangeLogEntry, direction)
    );
    const list = historyPathSegments(nameShapeItemsByIds(path, itemIds));
    if (isPenPointList(path)) {
        if (!Array.isArray(before) || !Array.isArray(after)) return null;
        const [were, are] = [before, after].map(penPointKeys);
        return were.length === are.length
            ? {
                  list: joinPathWithGlyphSeparator(list),
                  moves: were.map((key, place) => [key, are[place]])
              }
            : null;
    }
    const key = itemIds[itemIds.length - 1] ?? null;
    const moved = penPointKeyWith(historyPathSegments(path), key, after);
    return moved === key
        ? null
        : {
              list: joinPathWithGlyphSeparator(list.slice(0, -2)),
              moves: [[key, moved]]
          };
}

/**
 * The ids of an entry of a node’s pen point, once for each place that point
 * has had: it goes by its place, and what a collaborator changed in it after
 * it moved is noted under the new one.
 */
function itemIdsSince(
    entry: PathEntry,
    itemIds: (string | null)[],
    since: () => readonly PathEntry[]
): (string | null)[][] {
    const segments = historyPathSegments(String(entry.path || ''));
    const at = segments.findIndex((_, place) => isPenPointAt(segments, place));
    const key = itemIds[itemIds.length - 1];
    if (at < 0 || !key || !isKeyOfPlace(key)) return [itemIds];
    const list = joinPathWithGlyphSeparator(
        historyPathSegments(
            nameShapeItemsByIds(String(entry.path), itemIds)
        ).slice(0, at)
    );
    const keys = new Set<string>([key]);
    for (const later of [entry, ...since()]) {
        const moved = movedPenPoints(later);
        if (moved?.list !== list) continue;
        for (const [was, is] of moved.moves)
            if (was && is && (keys.has(was) || keys.has(is)))
                keys.add(was).add(is);
    }
    return [...keys].map((name) => [...itemIds.slice(0, -1), name]);
}

/**
 * `conflictTouchPathsForEntry`, with shapes and nodes named by their stored
 * ids, to compare an edit with what collaborators changed. They can have the
 * same item at another place: a drawing’s structure is one value, so theirs
 * can bring back a contour that was removed before the edit. `since` gives
 * what was logged from the edit on.
 */
export function conflictPathsByIdsForEntry(
    entry: PathEntry,
    since: () => readonly PathEntry[]
): string[] {
    const paths = conflictTouchPathsForEntry(entry);
    const { itemIds } = entry;
    if (!itemIds) return paths;
    const names = itemIdsSince(entry, itemIds, since);
    return paths.flatMap((path) =>
        names.map((ids) => nameShapeItemsByIds(path, ids))
    );
}

/**
 * The glyph whose set of drawings this change path adds, removes or
 * replaces whole (a station drawing, free drawing or variation drawing, or
 * the whole drawing list), or null.
 */
export function drawingSetChangeGlyphName(path: string): string | null {
    const segments = historyPathSegments(path);
    if (
        segments[0] === 'glyphs' &&
        segments.length >= 3 &&
        segments.length <= 4 &&
        segments[2] === 'layers'
    )
        return segments[1] ?? null;
    return null;
}

/**
 * The glyph whose set of drawings this change entry adds, removes or
 * replaces as a list (`glyphs.<name>:layers`), or null.
 *
 * A 4-segment `glyphs.<name>:layers.<id>` entry with `op === 'replace'` and
 * both `oldValue` and `newValue` present modifies an existing drawing (e.g. a
 * recomposition sparse delta) rather than changing the glyph’s set of drawings.
 */
export function entryChangesDrawingSet(entry: {
    op?: string;
    path?: string;
    oldValue?: unknown;
    newValue?: unknown;
    replayOldValue?: unknown;
    replayNewValue?: unknown;
}): string | null {
    const segments = historyPathSegments(String(entry.path || ''));
    if (segments[0] !== 'glyphs' || segments[2] !== 'layers' || !segments[1])
        return null;
    if (segments.length === 3) return segments[1];
    if (segments.length === 4) {
        if (entry.op === 'add' || entry.op === 'remove') return segments[1];
        const oldValue = historyReplayValue(entry as ChangeLogEntry, 'undo');
        const newValue = historyReplayValue(entry as ChangeLogEntry, 'redo');
        if (
            (oldValue == null && newValue != null) ||
            (oldValue != null && newValue == null)
        )
            return segments[1];
    }
    return null;
}

/** What makes a node interpolation-compatible: its type. Null when unknown. */
function nodeStructureSignature(node: unknown): string | null {
    if (!isPlainRecord(node)) return null;
    const nodeType = node.nodetype ?? node.type;
    return typeof nodeType === 'string' ? nodeType : null;
}

function nodesStructureSignature(nodes: unknown): string | null {
    if (!Array.isArray(nodes)) return null;
    const signatures = nodes.map(nodeStructureSignature);
    return signatures.every((signature) => signature !== null)
        ? signatures.join(',')
        : null;
}

/**
 * Extract only topology-affecting `format_specific` flags (stroke presence,
 * caps/joins, boolean subtraction) while leaving numeric stroke metrics
 * (`strokeWidth` > 0, `strokeHeight`, `strokePos`) non-structural (CT-54).
 */
function hasPenFlag(fs: unknown): boolean {
    if (!isPlainRecord(fs)) return false;
    if (fs['com.counterpunch.pen']) return true;
    const glyphsAttr = fs['com.schriftgestalt.Glyphs.attr'];
    return (
        isPlainRecord(glyphsAttr) && Boolean(glyphsAttr['com.counterpunch.pen'])
    );
}

function shapeFormatSpecificTopologySignature(fs: unknown): string {
    if (!isPlainRecord(fs)) return '0||||0|0';
    const strokeSrc = isPlainRecord(fs['com.schriftgestalt.Glyphs.attr'])
        ? fs['com.schriftgestalt.Glyphs.attr']
        : fs;
    const stroked =
        typeof strokeSrc.strokeWidth === 'number' && strokeSrc.strokeWidth > 0
            ? '1'
            : '0';
    const capStart =
        strokeSrc.lineCapStart !== undefined && strokeSrc.lineCapStart !== null
            ? String(strokeSrc.lineCapStart)
            : '';
    const capEnd =
        strokeSrc.lineCapEnd !== undefined && strokeSrc.lineCapEnd !== null
            ? String(strokeSrc.lineCapEnd)
            : '';
    const join =
        strokeSrc.lineJoin !== undefined && strokeSrc.lineJoin !== null
            ? String(strokeSrc.lineJoin)
            : '';
    const sub = fs['fip001-boolean'] === 'subtraction' ? '1' : '0';
    const pen = hasPenFlag(fs) ? '1' : '0';
    return `${stroked}|${capStart}|${capEnd}|${join}|${sub}|${pen}`;
}

function formatSpecificSubPathChangesTopology(
    subRest: string[],
    oldValue: unknown,
    newValue: unknown,
    addsOrRemoves: boolean
): boolean {
    if (subRest.length === 0) {
        return (
            shapeFormatSpecificTopologySignature(oldValue) !==
            shapeFormatSpecificTopologySignature(newValue)
        );
    }
    const joined = subRest.join('.');
    if (
        joined === 'com.counterpunch.pen' ||
        joined === 'com.schriftgestalt.Glyphs.attr.com.counterpunch.pen'
    ) {
        return Boolean(oldValue) !== Boolean(newValue);
    }
    if (joined === 'com.schriftgestalt.Glyphs.attr') {
        return (
            shapeFormatSpecificTopologySignature(oldValue) !==
            shapeFormatSpecificTopologySignature(newValue)
        );
    }
    let prop: string | null = null;
    if (subRest.length === 1) {
        prop = subRest[0];
    } else if (joined.startsWith('com.schriftgestalt.Glyphs.attr.')) {
        const nested = joined.slice('com.schriftgestalt.Glyphs.attr.'.length);
        if (!nested.includes('.')) prop = nested;
    }
    if (!prop) return false;
    if (prop === 'strokeWidth') {
        const oldStroked = typeof oldValue === 'number' && oldValue > 0;
        const newStroked = typeof newValue === 'number' && newValue > 0;
        return oldStroked !== newStroked;
    }
    if (prop === 'fip001-boolean') {
        return (oldValue === 'subtraction') !== (newValue === 'subtraction');
    }
    if (prop === 'lineCapStart' || prop === 'lineCapEnd' || prop === 'lineJoin')
        return addsOrRemoves || oldValue !== newValue;
    return false;
}

/** A path's open/closed state, node types, and topology flags, or a component's glyph. */
function shapeStructureSignature(shape: unknown): string | null {
    if (!isPlainRecord(shape)) return null;
    const fsSig = shapeFormatSpecificTopologySignature(shape.format_specific);
    if (typeof shape.reference === 'string')
        return `component:${shape.reference}:fs=${fsSig}`;
    const nodes = nodesStructureSignature(shape.nodes);
    return nodes === null
        ? null
        : `path:${String(shape.closed)}:${nodes}:fs=${fsSig}`;
}

function shapesStructureSignature(shapes: unknown): string | null {
    if (!Array.isArray(shapes)) return null;
    const signatures = shapes.map(shapeStructureSignature);
    return signatures.every((signature) => signature !== null)
        ? signatures.join('|')
        : null;
}

/** An anchor's interpolation identity: its name. Null when unknown. */
function anchorStructureSignature(anchor: unknown): string | null {
    if (!isPlainRecord(anchor)) return null;
    return typeof anchor.name === 'string' ? anchor.name : null;
}

function anchorsStructureSignature(anchors: unknown): string | null {
    if (!Array.isArray(anchors)) return null;
    const names = anchors.map(anchorStructureSignature);
    return names.every((name): name is string => name !== null)
        ? [...names].sort().join('\0')
        : null;
}

/** Signatures differ, or either side cannot be read: count it as changed. */
function structureSignaturesDiffer(
    signature: (value: unknown) => string | null,
    oldValue: unknown,
    newValue: unknown
): boolean {
    const before = signature(oldValue);
    const after = signature(newValue);
    return before === null || after === null || before !== after;
}

export function isBackgroundDrawingEntry(entry: ChangeLogEntry): boolean {
    const oldValue = historyReplayValue(entry, 'undo');
    const newValue = historyReplayValue(entry, 'redo');
    return (
        (isPlainRecord(newValue) && newValue.is_background === true) ||
        (isPlainRecord(oldValue) && oldValue.is_background === true)
    );
}

/**
 * Whether a history entry changes what interpolation needs to match across
 * a glyph’s drawings: a contour opened or closed, a node inserted, removed
 * or given another type, a shape or component added, removed, reordered or
 * swapped, or an anchor added, removed or renamed (an anchor missing on the
 * default station fails fontc with `BadAnchor { kind: NoDefault }`). Moving
 * points, components or anchors (x/y) does not. A glyph-level entry counts
 * as such a change.
 */
export function historyEntryChangesInterpolationStructure(
    entry: ChangeLogEntry
): boolean {
    const segments = historyPathSegments(String(entry.path || ''));
    if (segments[0] !== 'glyphs' || segments.length < 2) return false;
    if (segments.length < 4)
        return segments.length === 2 || segments[2] === 'layers';
    if (segments[2] !== 'layers') return false;
    const addsOrRemoves = entry.op === 'add' || entry.op === 'remove';
    const oldValue = historyReplayValue(entry, 'undo');
    const newValue = historyReplayValue(entry, 'redo');
    if (segments.length === 4) {
        if (isBackgroundDrawingEntry(entry)) return false;
        if (addsOrRemoves || !isPlainRecord(oldValue)) return true;
        if (!isPlainRecord(newValue)) return true;
        return (
            structureSignaturesDiffer(
                shapesStructureSignature,
                oldValue.shapes ?? [],
                newValue.shapes ?? []
            ) ||
            structureSignaturesDiffer(
                anchorsStructureSignature,
                oldValue.anchors ?? [],
                newValue.anchors ?? []
            )
        );
    }
    const area = segments[4];
    const rest = segments.slice(5);
    if (area === 'geometryTopology') return true;
    if (area === 'anchors' || area === 'anchorsById') {
        if (rest.length === 0) {
            const normalizeAnchorList = (value: unknown) =>
                area === 'anchorsById' && isPlainRecord(value)
                    ? Object.values(value)
                    : value;
            return (
                addsOrRemoves ||
                structureSignaturesDiffer(
                    anchorsStructureSignature,
                    normalizeAnchorList(oldValue),
                    normalizeAnchorList(newValue)
                )
            );
        }
        if (rest.length === 1) {
            return (
                addsOrRemoves ||
                structureSignaturesDiffer(
                    anchorStructureSignature,
                    oldValue,
                    newValue
                )
            );
        }
        return (
            rest.length === 2 &&
            rest[1] === 'name' &&
            (addsOrRemoves || oldValue !== newValue)
        );
    }
    if (area === 'shapeDataById') {
        if (rest.length === 0) return true;
        if (rest.length === 1) {
            if (addsOrRemoves) return true;
            const oldRec = isPlainRecord(oldValue) ? oldValue : null;
            const newRec = isPlainRecord(newValue) ? newValue : null;
            return (
                oldRec?.reference !== newRec?.reference ||
                shapeFormatSpecificTopologySignature(
                    oldRec?.format_specific
                ) !==
                    shapeFormatSpecificTopologySignature(
                        newRec?.format_specific
                    )
            );
        }
        if (rest[1] === 'format_specific') {
            return formatSpecificSubPathChangesTopology(
                rest.slice(2),
                oldValue,
                newValue,
                addsOrRemoves
            );
        }
        return (
            rest.length === 2 &&
            rest[1] === 'reference' &&
            (addsOrRemoves || oldValue !== newValue)
        );
    }
    if (area === 'shapes') {
        if (rest.length === 0) {
            return (
                addsOrRemoves ||
                structureSignaturesDiffer(
                    shapesStructureSignature,
                    oldValue,
                    newValue
                )
            );
        }
        if (rest.length === 1) {
            return (
                addsOrRemoves ||
                structureSignaturesDiffer(
                    shapeStructureSignature,
                    oldValue,
                    newValue
                )
            );
        }
        const key = rest[1];
        if (key === 'format_specific') {
            return formatSpecificSubPathChangesTopology(
                rest.slice(2),
                oldValue,
                newValue,
                addsOrRemoves
            );
        }
        if (rest.length === 2) {
            if (key === 'nodes') {
                return (
                    addsOrRemoves ||
                    structureSignaturesDiffer(
                        nodesStructureSignature,
                        oldValue,
                        newValue
                    )
                );
            }
            return (
                (key === 'closed' || key === 'reference') &&
                (addsOrRemoves || oldValue !== newValue)
            );
        }
        if (key !== 'nodes') return false;
        if (rest.length === 3) {
            return (
                addsOrRemoves ||
                structureSignaturesDiffer(
                    nodeStructureSignature,
                    oldValue,
                    newValue
                )
            );
        }
        return (
            rest.length === 4 &&
            (rest[3] === 'nodetype' || rest[3] === 'type') &&
            (addsOrRemoves || oldValue !== newValue)
        );
    }
    return false;
}

export function createHistoryPathOverlapMatcher(
    paths: string[]
): (otherPath: string, otherSegs?: string[]) => boolean {
    const pathSet = new Set(paths);
    const pathSegmentsList = paths.map(historyPathSegments);
    return (otherPath: string, otherSegs?: string[]): boolean => {
        if (pathSet.has(otherPath)) return true;
        const segs = otherSegs ?? historyPathSegments(otherPath);
        return pathSegmentsList.some((leftSegs) =>
            historyPathSegmentsOverlap(leftSegs, segs)
        );
    };
}

export function isDrawingPathInGlyphSet(
    segs: string[],
    glyphSet: Set<string>
): boolean {
    return (
        segs.length >= 3 &&
        segs[0] === 'glyphs' &&
        segs[2] === 'layers' &&
        glyphSet.has(segs[1])
    );
}
