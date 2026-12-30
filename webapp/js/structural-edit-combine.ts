/**
 * Puts a lost structural edit back on top of the simultaneous one that
 * replaced it (CT-95), when its author asks for it. What the two edits may
 * have in common is decided in Rust (`structure_combine.rs`); the result is
 * written as an ordinary edit, computed from what stands at that moment.
 */
import {
    GLYPHS_COMPONENT_ALIGNMENT_KEY,
    type Font,
    type Glyph
} from './babelfont-model';
import type { Babelfont } from './babelfont';
import { runBridgeTransaction } from './bridge-transaction';
import {
    DRAWING_GEOMETRY_TOPOLOGY_KEY,
    reconstructShapesFromGeometry
} from './change-bridge-ydoc';
import { recordCollabTrace } from './collab-trace';
import { assertNoComponentCycle } from './component-cycle';
import { pathHasSubtractionFlag } from './punch-fill-contours';
import { combineStructures } from './rust-yrs';
import {
    drawingMap,
    readGeometry,
    type LostStructuralEdit,
    type StoredGeometry
} from './structural-edit-watch';
import { isRecord } from './type-guards';

/** Corner components and hints name points by their place. */
const GLYPHS_LAYER_HINTS_KEY = 'com.schriftgestalt.Glyphs.layerHints';

type CombinedDrawing = {
    drawingId: string;
    shapes: Record<string, unknown>[];
    renewed: Set<string>;
};

export type CombinedEdits = {
    /** The drawings to write; null when the edits can’t be combined. */
    drawings: CombinedDrawing[] | null;
    /** Drawings whose points corresponded to others’ and now don’t. */
    apart: string[];
};

const NOT_COMBINED: CombinedEdits = { drawings: null, apart: [] };

type Shape = Record<string, unknown> & { id: string; n?: string[] };

const readShapes = (structure: string): Shape[] =>
    (JSON.parse(structure) as { shapes: Shape[] }).shapes;

/** As text, with the keys in one order. */
function textOf(value: unknown): string {
    return JSON.stringify(value, (_key, entry: unknown) =>
        isRecord(entry)
            ? Object.fromEntries(
                  Object.entries(entry).sort(([one], [other]) =>
                      one < other ? -1 : 1
                  )
              )
            : entry
    );
}

/** A shape apart from its ids. */
const contentOf = ({ id: _id, nodes, ...rest }: Record<string, unknown>) =>
    textOf({
        ...rest,
        nodes: (nodes as Record<string, unknown>[] | undefined)?.map(
            ({ id: _nodeId, ...node }) => node
        )
    });

/** Shapes come and go only where their order means nothing. */
const hasFixedPlace = ({ format_specific: extra }: Record<string, unknown>) =>
    isRecord(extra) &&
    (pathHasSubtractionFlag(extra) ||
        Number(extra[GLYPHS_COMPONENT_ALIGNMENT_KEY]) === 1);

/**
 * Whether the shapes that the lost edit changed or removed hold what they
 * held when it was lost. Their points may have moved since, or in the very
 * edit that replaced it; the lost edit would then bend or delete what its
 * author never saw. A sidebearing is an offset of the drawing and moves
 * nothing here.
 */
function isAsLost(
    { structures, geometry }: LostStructuralEdit,
    now: StoredGeometry
): boolean {
    if (!structures) return false;
    const [base, ours] = [structures.base, structures.ours].map(readShapes);
    const left = new Map(ours.map((shape) => [shape.id, shape]));
    return base.every((shape) => {
        const mine = left.get(shape.id);
        if (textOf(mine) === textOf(shape)) return true;
        // Not known, as after a reload.
        if (!geometry) return false;
        const points = [...(shape.n ?? []), ...(mine?.n ?? [])];
        const isSame = (key: keyof StoredGeometry, id: string): boolean =>
            textOf(geometry[key][id]) === textOf(now[key][id]);
        return (
            isSame('data', shape.id) &&
            points.every((id) => isSame('positions', id))
        );
    });
}

/** Whether the glyph can have the component: it exists, and makes no loop. */
function canRefer(font: Font | null, glyph: string, component: string) {
    if (!font?.findGlyph(component)) return false;
    try {
        assertNoComponentCycle(glyph, component, (name) =>
            font._componentNamesOf(name)
        );
        return true;
    } catch {
        return false;
    }
}

/** What the lost edits of one glyph and the edits that stand give together. */
export function combineEdits(
    lost: readonly LostStructuralEdit[]
): CombinedEdits {
    const engine = window.patchSyncEngine;
    const found = engine?.structuralVersionsOf?.(lost);
    if (!found) return NOT_COMBINED;
    const glyphId = lost[0].documentId.slice('glyph:'.length);
    const glyphName = engine?.glyphNameForId?.(glyphId) ?? lost[0].glyphName;
    try {
        const { drawings, apart } = combine(found);
        const isPossible = drawings?.every((drawing) =>
            canPutBack(drawing, found.doc, lost, glyphName)
        );
        return { drawings: isPossible ? drawings : null, apart };
    } catch (error) {
        // Such as a position or shape data that the document lacks.
        recordCollabTrace('structural-edits-not-combined', [], {
            document: lost[0].documentId,
            error: String(error)
        });
        return NOT_COMBINED;
    }
}

/** Whether a drawing still fits what the author of the lost edit saw. */
function canPutBack(
    { drawingId, shapes, renewed }: CombinedDrawing,
    doc: Parameters<typeof drawingMap>[0],
    lost: readonly LostStructuralEdit[],
    glyphName: string
): boolean {
    const edit = lost.find((candidate) => candidate.drawingId === drawingId);
    const now = readGeometry(doc, drawingId);
    if (!edit?.structures || !now || !isAsLost(edit, now)) return false;
    const inBase = new Set(
        readShapes(edit.structures.base).map(({ id }) => id)
    );
    const isNew = ({ id }: Record<string, unknown>): boolean =>
        !inBase.has(String(id));
    const isOurs = ({ id }: Record<string, unknown>): boolean =>
        renewed.has(String(id));
    const theirs = new Set(
        shapes.filter((shape) => isNew(shape) && !isOurs(shape)).map(contentOf)
    );
    return shapes
        .filter(isNew)
        .filter(isOurs)
        .every((shape) => {
            // The author, or somebody else, has drawn it again by hand.
            if (theirs.has(contentOf(shape))) return false;
            return (
                typeof shape.reference !== 'string' ||
                canRefer(
                    window.currentFontModel ?? null,
                    glyphName,
                    shape.reference
                )
            );
        });
}

function combine({
    doc,
    versions
}: NonNullable<
    ReturnType<
        NonNullable<typeof window.patchSyncEngine>['structuralVersionsOf']
    >
>): CombinedEdits {
    let orderMatters = false;
    const inDocument = versions.map(({ drawingId, base, ours, theirs }) => {
        const drawing = drawingMap(doc, drawingId)!;
        const plain = (key: string): Record<string, unknown> =>
            (
                drawing.get(key) as { toJSON(): Record<string, unknown> }
            ).toJSON();
        const positions = plain('nodePositionsById');
        const data = plain('shapeDataById');
        const extra = drawing.toJSON().format_specific;
        const hints = isRecord(extra) && extra[GLYPHS_LAYER_HINTS_KEY];
        const outline = (structure: unknown): Record<string, unknown>[] =>
            reconstructShapesFromGeometry(structure, positions, data);
        // All versions have to be complete, not only the result.
        orderMatters ||=
            (Array.isArray(hints) && hints.length > 0) ||
            [base, ours, theirs].some((version) =>
                outline(JSON.parse(version)).some(hasFixedPlace)
            );
        const current = drawing.get(DRAWING_GEOMETRY_TOPOLOGY_KEY) as string;
        return { outline, current: textOf(readShapes(current)) };
    });
    const drawings = versions.map(
        ({ base, ours, theirs }) =>
            `{"base":${base},"ours":${ours},"theirs":${theirs}}`
    );
    const { combined, apart } = combineStructures(
        `[${drawings.join(',')}]`,
        orderMatters
    );
    return {
        apart: apart.map((index) => versions[index].drawingId),
        drawings:
            combined &&
            combined.flatMap(({ structure, ours }, index) => {
                const { outline, current } = inDocument[index];
                if (textOf(structure.shapes) === current) return [];
                const { drawingId } = versions[index];
                const shapes = outline(structure);
                return [{ drawingId, shapes, renewed: new Set(ours) }];
            })
    };
}

/** Writes them as one step the user can undo. */
export function writeCombinedEdits(
    glyph: Glyph,
    drawings: readonly CombinedDrawing[]
): void {
    runBridgeTransaction(
        window.patchSyncEngine,
        'Combine edits',
        null,
        { compileChangeSource: 'keyboard-outline', compileEditType: null },
        () => {
            for (const { drawingId, shapes, renewed } of drawings) {
                const drawing = glyph.findDrawingById(drawingId);
                if (!drawing)
                    throw new Error(`Drawing ${drawingId} is not in the font.`);
                drawing._replaceShapes(
                    shapes as unknown as Babelfont.Shape[],
                    renewed
                );
            }
        }
    );
}
