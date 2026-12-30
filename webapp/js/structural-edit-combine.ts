/**
 * Puts a lost structural edit back on top of the simultaneous one that
 * replaced it (CT-95), when its author asks for it. What the two edits may
 * have in common is decided in Rust (`structure_combine.rs`); the result is
 * written as an ordinary edit, computed from what stands at that moment.
 */
import { GLYPHS_COMPONENT_ALIGNMENT_KEY, type Glyph } from './babelfont-model';
import type { Babelfont } from './babelfont';
import { runBridgeTransaction } from './bridge-transaction';
import {
    DRAWING_GEOMETRY_TOPOLOGY_KEY,
    reconstructShapesFromGeometry
} from './change-bridge-ydoc';
import { recordCollabTrace } from './collab-trace';
import { pathHasSubtractionFlag } from './punch-fill-contours';
import { combineStructures } from './rust-yrs';
import { drawingMap, type LostStructuralEdit } from './structural-edit-watch';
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

const shapesOf = (structure: string): string =>
    JSON.stringify((JSON.parse(structure) as { shapes: unknown }).shapes);

/** Shapes come and go only where their order means nothing. */
const hasFixedPlace = ({ format_specific: extra }: Record<string, unknown>) =>
    isRecord(extra) &&
    (pathHasSubtractionFlag(extra) ||
        Number(extra[GLYPHS_COMPONENT_ALIGNMENT_KEY]) === 1);

/** What the lost edits of one glyph and the edits that stand give together. */
export function combineEdits(
    lost: readonly LostStructuralEdit[]
): CombinedEdits {
    const found = window.patchSyncEngine?.structuralVersionsOf?.(lost);
    if (!found) return NOT_COMBINED;
    try {
        return combine(found);
    } catch (error) {
        // Such as a position or shape data that the document lacks.
        recordCollabTrace('structural-edits-not-combined', [], {
            document: lost[0].documentId,
            error: String(error)
        });
        return NOT_COMBINED;
    }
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
        return { outline, current: shapesOf(current) };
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
                if (JSON.stringify(structure.shapes) === current) return [];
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
