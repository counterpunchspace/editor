/**
 * Update live editor UI after glyphs are deleted.
 *
 * Text buffer contents are left intact so typed/encoded characters whose
 * glyphs were deleted continue to shape as .notdef. If glyph-edit mode is
 * focused on a deleted glyph, exit back to text mode.
 */

import { parseFeatureVariationGlyphName } from './babelfont-model';
import { parseGlyphStackSegment } from './rename-glyphs-ui-context';

function isDeletedGlyphName(
    glyphName: string,
    deletedNames: ReadonlySet<string>
): boolean {
    if (!glyphName) {
        return false;
    }
    if (deletedNames.has(glyphName)) {
        return true;
    }
    const fv = parseFeatureVariationGlyphName(glyphName);
    return !!fv && deletedNames.has(fv.baseName);
}

/** True when any glyph_stack segment names a deleted glyph. */
export function glyphStackReferencesDeletedGlyph(
    stack: string,
    deletedNames: ReadonlySet<string>
): boolean {
    if (!stack || deletedNames.size === 0) {
        return false;
    }
    return stack.split('>').some((segment) => {
        const parsed = parseGlyphStackSegment(segment);
        return !!parsed && isDeletedGlyphName(parsed.glyphName, deletedNames);
    });
}

export function applyGlyphDeleteUiContext(
    deletedNames: ReadonlySet<string>,
    codepointsByDeletedName: ReadonlyMap<string, readonly number[]>
): void {
    if (deletedNames.size === 0) {
        return;
    }

    const canvas = window.glyphCanvas;
    const outlineEditor = canvas?.outlineEditor;
    const stackReferencesDeleted = Boolean(
        outlineEditor &&
        glyphStackReferencesDeletedGlyph(
            outlineEditor.glyphStack || '',
            deletedNames
        )
    );
    const editingDeletedGlyph =
        !!outlineEditor?.active &&
        (isDeletedGlyphName(
            outlineEditor.currentGlyphName || '',
            deletedNames
        ) ||
            stackReferencesDeleted);

    if (
        editingDeletedGlyph &&
        typeof canvas?.exitGlyphEditMode === 'function'
    ) {
        canvas.exitGlyphEditMode();
    }

    // PM-354: Only reshape the live text run and schedule a full canvas UI
    // update when the deleted glyph(s) or their codepoints actually appear in
    // the active text run or editor stack.
    const textRun = canvas?.textRunEditor;
    let affectsTextRun = editingDeletedGlyph || stackReferencesDeleted;
    if (!affectsTextRun && textRun) {
        const glyphNameBuffer = (
            textRun as { glyphNameBuffer?: readonly string[] }
        ).glyphNameBuffer;
        if (
            Array.isArray(glyphNameBuffer) &&
            glyphNameBuffer.some((g) => isDeletedGlyphName(g, deletedNames))
        ) {
            affectsTextRun = true;
        }
    }
    if (!affectsTextRun && textRun && codepointsByDeletedName.size > 0) {
        const textBuffer = (textRun as { textBuffer?: string }).textBuffer;
        if (typeof textBuffer === 'string' && textBuffer.length > 0) {
            const deletedCodepoints = new Set<number>();
            for (const codepoints of codepointsByDeletedName.values()) {
                for (const cp of codepoints) {
                    deletedCodepoints.add(cp);
                }
            }
            if (deletedCodepoints.size > 0) {
                for (const ch of textBuffer) {
                    const cp = ch.codePointAt(0);
                    if (cp !== undefined && deletedCodepoints.has(cp)) {
                        affectsTextRun = true;
                        break;
                    }
                }
            }
        }
    }

    // Keep the text buffer unchanged so missing glyphs render as .notdef.
    if (textRun && affectsTextRun) {
        textRun.shapeText?.();
        textRun.call?.('textchanged', { programmatic: true });
    }

    if (!outlineEditor) {
        return;
    }

    if (
        glyphStackReferencesDeletedGlyph(
            outlineEditor.glyphStack || '',
            deletedNames
        )
    ) {
        outlineEditor.glyphStack = '';
        if (window.stateManager) {
            window.stateManager.editor_glyph_stack = '';
        }
        window.dispatchEvent(
            new CustomEvent('glyphStackChanged', {
                detail: { glyphStack: '' }
            })
        );
    }

    if (affectsTextRun) {
        if (typeof canvas?.doUIUpdateAsync === 'function') {
            void canvas.doUIUpdateAsync();
        } else {
            canvas?.doUIUpdate?.();
        }
    }
}
