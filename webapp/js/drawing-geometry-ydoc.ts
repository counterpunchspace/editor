/**
 * Normalized drawing outline storage for Y.Doc.
 *
 * Thin TypeScript wrapper over `counterpunch-core::drawing_geometry` and
 * `counterpunch-core::ydoc_write`. Coordinates live in `nodePositionsById` as
 * one packed scalar per node; path grammar lives in one atomic
 * `geometryTopology` string.
 */

import * as Y from './rust-yrs';
import { recordCollabTrace } from './collab-trace';
import { getRustDocBackend } from './rust-doc-store';
import { isPlainObject, isYMap, yMapGet, yMapHas } from './yjs-prelim';

export function isYTypeNewInCurrentTransaction(
    type: Y.Map<unknown> | Y.Array<unknown>
): boolean {
    const doc = type.doc;
    if (!doc) {
        return true;
    }
    return doc._currentTxnId > 0 && type._createdInTxnId === doc._currentTxnId;
}

export function recordLateDrawingChildMap(
    drawingMap: Y.Map<unknown>,
    key: string
): void {
    if (isYTypeNewInCurrentTransaction(drawingMap)) {
        return;
    }
    const drawingsMap = drawingMap.parent;
    const glyphMap = drawingsMap?.parent;
    const glyphName =
        glyphMap instanceof Y.Map ? yMapGet(glyphMap, 'name') : undefined;
    const drawingId = drawingMap._item?.parentSub;
    recordCollabTrace(
        'drawing-child-map-created-late',
        typeof glyphName === 'string' ? [glyphName] : [],
        {
            drawing: typeof drawingId === 'string' ? drawingId : null,
            key
        }
    );
}

export function generateStableId(): string {
    if (
        typeof crypto !== 'undefined' &&
        typeof crypto.randomUUID === 'function'
    ) {
        return crypto.randomUUID();
    }
    return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

export const GEOMETRY_TOPOLOGY_VERSION = 1;
export const DRAWING_GEOMETRY_TOPOLOGY_KEY = 'geometryTopology';
export const DRAWING_NODE_POSITIONS_KEY = 'nodePositionsById';
export const DRAWING_SHAPE_DATA_KEY = 'shapeDataById';

const PATH_KIND = 'P';
const COMPONENT_KIND = 'C';

export type GeometryTopology = {
    v: number;
    g: number;
    shapes: GeometryShape[];
};

export type PathGeometryShape = {
    id: string;
    k: typeof PATH_KIND;
    c: boolean;
    n: string[];
    t: string[];
    s: boolean[];
};

export type ComponentGeometryShape = {
    id: string;
    k: typeof COMPONENT_KIND;
};

export type GeometryShape = PathGeometryShape | ComponentGeometryShape;

type Unsafe = Record<string, unknown>;

export class DrawingGeometryIntegrityError extends TypeError {
    constructor(message: string) {
        super(message);
        this.name = 'DrawingGeometryIntegrityError';
    }
}

function rethrowRustGeometryError(err: unknown): never {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.startsWith('INTEGRITY:')) {
        throw new DrawingGeometryIntegrityError(msg.slice('INTEGRITY:'.length));
    }
    if (msg.startsWith('TYPE:')) {
        throw new TypeError(msg.slice('TYPE:'.length));
    }
    throw new TypeError(msg);
}

export function encodePackedXY(x: unknown, y: unknown): string {
    const nx = Number(x);
    const ny = Number(y);
    if (!Number.isFinite(nx) || !Number.isFinite(ny)) {
        throw new TypeError('Node coordinates must be finite numbers.');
    }
    return `${nx} ${ny}`;
}

export function decodePackedXY(packed: unknown): { x: number; y: number } {
    if (typeof packed !== 'string') {
        throw new TypeError('Packed node position must be a string.');
    }
    const parts = packed.split(' ');
    if (parts.length !== 2) {
        throw new TypeError('Packed node position must be "x y".');
    }
    const x = Number(parts[0]);
    const y = Number(parts[1]);
    if (!Number.isFinite(x) || !Number.isFinite(y)) {
        throw new TypeError('Packed node position must be finite.');
    }
    return { x, y };
}

export function encodeGeometryTopology(topology: GeometryTopology): string {
    const backend = getRustDocBackend();
    try {
        return backend.ydoc_encode_geometry_topology!(JSON.stringify(topology));
    } catch (err) {
        throw new TypeError(err instanceof Error ? err.message : String(err));
    }
}

export function decodeGeometryTopology(raw: unknown): GeometryTopology {
    if (typeof raw !== 'string') {
        throw new TypeError('geometryTopology must be a JSON string.');
    }
    const backend = getRustDocBackend();
    try {
        return JSON.parse(
            backend.ydoc_decode_geometry_topology!(raw)
        ) as GeometryTopology;
    } catch (err) {
        throw new TypeError(err instanceof Error ? err.message : String(err));
    }
}

function ensureInputShapeAndNodeIds(shapes: unknown[]): void {
    for (const raw of shapes) {
        if (!isPlainObject(raw)) {
            continue;
        }
        if (typeof raw.id !== 'string' || !raw.id) {
            raw.id = generateStableId();
        }
        if (Array.isArray(raw.nodes)) {
            for (const node of raw.nodes) {
                if (
                    isPlainObject(node) &&
                    (typeof node.id !== 'string' || !node.id)
                ) {
                    node.id = generateStableId();
                }
            }
        }
    }
}

export function splitShapesForYDoc(shapes: unknown[]): {
    topology: GeometryTopology;
    positions: Record<string, string>;
    shapeData: Record<string, Unsafe>;
} {
    ensureInputShapeAndNodeIds(shapes);
    const backend = getRustDocBackend();
    try {
        return JSON.parse(
            backend.ydoc_split_shapes_for_ydoc!(JSON.stringify(shapes))
        ) as {
            topology: GeometryTopology;
            positions: Record<string, string>;
            shapeData: Record<string, Unsafe>;
        };
    } catch (err) {
        rethrowRustGeometryError(err);
    }
}

export function reconstructShapesFromGeometry(
    topology: GeometryTopology,
    positions: Record<string, unknown>,
    shapeData: Record<string, unknown>
): Unsafe[] {
    const backend = getRustDocBackend();
    try {
        return JSON.parse(
            backend.ydoc_reconstruct_shapes_from_geometry!(
                JSON.stringify(topology),
                JSON.stringify(positions ?? {}),
                JSON.stringify(shapeData ?? {})
            )
        ) as Unsafe[];
    } catch (err) {
        rethrowRustGeometryError(err);
    }
}

function requireGeometryChildMap(
    drawingMap: Y.Map<unknown>,
    key: string
): Y.Map<unknown> {
    const childMap = yMapGet(drawingMap, key);
    if (!isYMap(childMap)) {
        throw new DrawingGeometryIntegrityError(
            childMap === undefined
                ? `The drawing’s geometry has no ${key} map.`
                : `The drawing’s ${key} is not a map.`
        );
    }
    return childMap;
}

export function writeDrawingGeometry(
    drawingMap: Y.Map<unknown>,
    shapes: unknown[],
    toYType: (value: unknown) => unknown = (value) => value,
    _updateYMap?: (
        existing: Y.Map<unknown>,
        next: Record<string, unknown>
    ) => void
): void {
    ensureInputShapeAndNodeIds(shapes);
    const doc = drawingMap.doc;
    if (doc && drawingMap.rustRefId > 0) {
        doc.transact(() => {
            const hadTopology = yMapHas(
                drawingMap,
                DRAWING_GEOMETRY_TOPOLOGY_KEY
            );
            if (!hadTopology) {
                if (!isYMap(yMapGet(drawingMap, DRAWING_NODE_POSITIONS_KEY))) {
                    recordLateDrawingChildMap(
                        drawingMap,
                        DRAWING_NODE_POSITIONS_KEY
                    );
                }
                if (!isYMap(yMapGet(drawingMap, DRAWING_SHAPE_DATA_KEY))) {
                    recordLateDrawingChildMap(
                        drawingMap,
                        DRAWING_SHAPE_DATA_KEY
                    );
                }
            }
            const backend = getRustDocBackend();
            try {
                backend.yrs_map_write_drawing_geometry!(
                    doc.handle,
                    drawingMap.rustRefId,
                    JSON.stringify(shapes)
                );
            } catch (err) {
                rethrowRustGeometryError(err);
            }
        });
        return;
    }

    // Detached/prelim Y.Map path (not yet attached to a RustYrsDoc)
    const { topology, positions, shapeData } = splitShapesForYDoc(shapes);
    const previousRaw = yMapGet(drawingMap, DRAWING_GEOMETRY_TOPOLOGY_KEY);
    const previous =
        previousRaw !== undefined ? decodeGeometryTopology(previousRaw) : null;
    topology.g = (previous?.g ?? 0) + 1;
    drawingMap.set(
        DRAWING_GEOMETRY_TOPOLOGY_KEY,
        encodeGeometryTopology(topology)
    );
    let posMapRaw = yMapGet(drawingMap, DRAWING_NODE_POSITIONS_KEY);
    let posMap: Y.Map<unknown>;
    if (!isYMap(posMapRaw)) {
        if (previous) {
            throw new DrawingGeometryIntegrityError(
                `The drawing’s geometry has no ${DRAWING_NODE_POSITIONS_KEY} map.`
            );
        }
        posMap = new Y.Map<unknown>();
        drawingMap.set(DRAWING_NODE_POSITIONS_KEY, posMap);
    } else {
        posMap = posMapRaw;
    }
    for (const [k, v] of Object.entries(positions)) {
        if (yMapGet(posMap, k) !== v) {
            posMap.set(k, v);
        }
    }
    let sdMapRaw = yMapGet(drawingMap, DRAWING_SHAPE_DATA_KEY);
    let sdMap: Y.Map<unknown>;
    if (!isYMap(sdMapRaw)) {
        if (previous) {
            throw new DrawingGeometryIntegrityError(
                `The drawing’s geometry has no ${DRAWING_SHAPE_DATA_KEY} map.`
            );
        }
        sdMap = new Y.Map<unknown>();
        drawingMap.set(DRAWING_SHAPE_DATA_KEY, sdMap);
    } else {
        sdMap = sdMapRaw;
    }
    for (const [k, v] of Object.entries(shapeData)) {
        sdMap.set(k, toYType(v));
    }
}

export function assertDrawingGeometryComplete(
    drawingMap: Y.Map<unknown>
): void {
    const doc = drawingMap.doc;
    if (doc && drawingMap.rustRefId > 0) {
        const backend = getRustDocBackend();
        try {
            backend.yrs_map_assert_drawing_geometry_complete!(
                doc.handle,
                drawingMap.rustRefId
            );
        } catch (err) {
            rethrowRustGeometryError(err);
        }
        return;
    }
    if (!yMapHas(drawingMap, DRAWING_GEOMETRY_TOPOLOGY_KEY)) {
        return;
    }
    const topology = decodeGeometryTopology(
        yMapGet(drawingMap, DRAWING_GEOMETRY_TOPOLOGY_KEY)
    );
    const positionMap = requireGeometryChildMap(
        drawingMap,
        DRAWING_NODE_POSITIONS_KEY
    );
    const shapeDataMap = requireGeometryChildMap(
        drawingMap,
        DRAWING_SHAPE_DATA_KEY
    );
    reconstructShapesFromGeometry(
        topology,
        positionMap.toJSON(),
        shapeDataMap.toJSON()
    );
}

export function readDrawingGeometry(
    drawingMap: Y.Map<unknown>
): Unsafe[] | null {
    const doc = drawingMap.doc;
    if (doc && drawingMap.rustRefId > 0) {
        const backend = getRustDocBackend();
        try {
            const raw = backend.yrs_map_read_drawing_geometry!(
                doc.handle,
                drawingMap.rustRefId
            );
            return raw === undefined || raw === null
                ? null
                : (JSON.parse(raw) as Unsafe[]);
        } catch (err) {
            rethrowRustGeometryError(err);
        }
    }
    const rawTopology = yMapGet(drawingMap, DRAWING_GEOMETRY_TOPOLOGY_KEY);
    if (rawTopology === undefined) {
        return null;
    }
    const topology = decodeGeometryTopology(rawTopology);
    const positionsMap = requireGeometryChildMap(
        drawingMap,
        DRAWING_NODE_POSITIONS_KEY
    );
    const shapeDataMap = requireGeometryChildMap(
        drawingMap,
        DRAWING_SHAPE_DATA_KEY
    );
    return reconstructShapesFromGeometry(
        topology,
        positionsMap.toJSON(),
        shapeDataMap.toJSON()
    );
}

export function writeNodePosition(
    drawingMap: Y.Map<unknown>,
    nodeId: string,
    x: number,
    y: number
): void {
    const positionMap = requireGeometryChildMap(
        drawingMap,
        DRAWING_NODE_POSITIONS_KEY
    );
    const packed = encodePackedXY(x, y);
    if (yMapGet(positionMap, nodeId) === packed) {
        return;
    }
    positionMap.set(nodeId, packed);
}

export function geometryHasNormalizedStorage(
    drawingMap: Y.Map<unknown>
): boolean {
    return yMapHas(drawingMap, DRAWING_GEOMETRY_TOPOLOGY_KEY);
}

export function getDrawingTopology(
    drawingMap: Y.Map<unknown>
): GeometryTopology {
    return decodeGeometryTopology(
        yMapGet(drawingMap, DRAWING_GEOMETRY_TOPOLOGY_KEY)
    );
}

export function topologyEqualsForNodes(
    previousNodes: unknown[],
    nextNodes: unknown[]
): boolean {
    if (previousNodes.length !== nextNodes.length) {
        return false;
    }
    return previousNodes.every((node, index) => {
        const previous = isPlainObject(node) ? node : null;
        const next = isPlainObject(nextNodes[index]) ? nextNodes[index] : null;
        if (!previous || !next) {
            return false;
        }
        return (
            previous.id === next.id &&
            typeof next.nodetype === 'string' &&
            previous.nodetype === next.nodetype &&
            (previous.smooth === true) === (next.smooth === true)
        );
    });
}
