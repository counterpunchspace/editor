import type { Font, Glyph } from '../babelfont-model';
import { withDeferredAutomaticKerningGroups } from '../model-helpers';
import {
    runBridgeTransaction,
    type BridgeTransactionHost
} from '../bridge-transaction';
import type { CompositionPlan, GlyphDrawing } from './composition-planner';
import { rememberPlaceholderDrawing } from './placeholder-outlines';

type Bridge = BridgeTransactionHost & {
    assertLocalWriteAllowed?(action: string): void;
    setTransactionIntent?(key: string, value: unknown): void;
};

/** Apply a composition plan as one undoable transaction. The ccmp block is written by the feature generator. */
export function applyCompositionPlan(
    font: Font,
    plan: CompositionPlan,
    label: string
): void {
    const bridge = window.patchSyncEngine as Bridge | undefined;
    const run = () => {
        bridge?.setTransactionIntent?.('ccmp', {
            add: plan.ccmpAdd,
            remove: plan.ccmpRemove,
            components: plan.ccmpComponents
        });
        if (plan.arabicAdd || plan.arabicRemove) {
            bridge?.setTransactionIntent?.('arabic', {
                add: plan.arabicAdd || {},
                remove: plan.arabicRemove || []
            });
        }
        for (const glyph of plan.create) {
            if (
                font._hasKnownGlyphName
                    ? font._hasKnownGlyphName(glyph.name)
                    : font.findGlyph(glyph.name)
            ) {
                continue;
            }
            const category = glyph.category === 'Mark' ? 'Mark' : 'Base';
            const added = font.addGlyph(glyph.name, category);
            added.codepoints = glyph.codepoints;
            if (glyph.drawing) {
                placeDrawing(added, glyph.drawing, font.upm || 1000);
            } else {
                if (glyph.width === 0) {
                    for (const drawing of added.drawings || []) {
                        drawing.width = 0;
                    }
                }
                placeAnchors(added, glyph.anchors);
            }
        }
        for (const name of plan.clearShells) {
            clearGlyph(font.findGlyph(name));
        }
        for (const composite of plan.composites) {
            const glyph = font.findGlyph(composite.name);
            if (!glyph) {
                continue;
            }
            withDeferredAutomaticKerningGroups(() => {
                for (const drawing of glyph.drawings || []) {
                    clearDrawingShapes(drawing);
                    for (const component of composite.components) {
                        drawing.addComponent(component);
                    }
                }
            });
            for (const drawing of glyph.drawings || []) {
                if (
                    !drawing.is_background &&
                    drawing.isAutomaticAlignedDrawing()
                ) {
                    drawing.assignAutomaticCompositeKerningGroups();
                    break;
                }
            }
        }
        for (const planned of plan.create) {
            const glyph = font.findGlyph(planned.name);
            if (!glyph) {
                continue;
            }
            glyph.category = planned.category === 'Mark' ? 'Mark' : 'Base';
        }
        if (plan.deletes?.length) {
            font.deleteGlyphs(plan.deletes);
        }
    };
    if (!bridge) {
        run();
        return;
    }
    bridge.assertLocalWriteAllowed?.(`edit “${label}”`);
    runBridgeTransaction(
        bridge,
        label,
        null,
        {
            compileChangeSource: 'model-edit',
            compileEditType: null
        },
        run
    );
}

function placeDrawing(glyph: Glyph, drawing: GlyphDrawing, upm: number): void {
    rememberPlaceholderDrawing(glyph.name, drawing);
    const scale = upm / (drawing.upm || upm || 1000);
    for (const target of glyph.drawings || []) {
        target.width = drawing.width * scale;
        for (const anchor of drawing.anchors) {
            target.addAnchor(anchor.x * scale, anchor.y * scale, anchor.name);
        }
    }
}

function placeAnchors(
    glyph: Glyph,
    anchors: Array<{ stationId: string; name: string; x: number; y: number }>
): void {
    for (const anchor of anchors) {
        const drawing = (glyph.drawings || []).find(
            (candidate) =>
                candidate.station?.master === anchor.stationId ||
                candidate.id === anchor.stationId
        );
        drawing?.addAnchor(anchor.x, anchor.y, anchor.name);
    }
}

function clearGlyph(glyph: Glyph | undefined): void {
    if (!glyph) {
        return;
    }
    for (const drawing of glyph.drawings || []) {
        clearDrawingShapes(drawing);
    }
}

function clearDrawingShapes(drawing: {
    shapes?: unknown[];
    removeShape(index: number): void;
}): void {
    const shapes = drawing.shapes;
    if (!shapes?.length) {
        return;
    }
    // Delete from the end. Two removals of index 0 share one Yjs path and
    // collapse into a single delete, which keeps every shape after the first.
    for (let index = shapes.length - 1; index >= 0; index -= 1) {
        drawing.removeShape(index);
    }
}
