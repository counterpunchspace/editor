/**
 * Rewrite editor text-buffer / glyph-stack strings after glyph renames.
 * Pure helpers so Jest can cover encoding without the full canvas.
 */

import {
    formatFeatureVariationGlyphName,
    parseFeatureVariationGlyphName
} from './babelfont-model';

const WHITESPACE_RE = /\s/;

function isWhitespaceCharacter(char: string): boolean {
    return WHITESPACE_RE.test(char);
}

/**
 * Rewrite raw text-buffer syntax for a simultaneous glyph rename map.
 *
 * - `/oldName` explicit tokens become `/newName` (terminator preserved).
 * - Encoded characters stay characters: the renamed glyph keeps its
 *   codepoints, and only shaped characters get GPOS/GSUB.
 * - `//` literal-slash escapes are left intact.
 */
export function rewriteTextBufferForGlyphRenames(
    text: string,
    renames: ReadonlyMap<string, string>
): string {
    if (!text || renames.size === 0) {
        return text;
    }

    let result = '';
    let index = 0;
    while (index < text.length) {
        if (
            text[index] === '/' &&
            index + 1 < text.length &&
            text[index + 1] === '/'
        ) {
            result += '//';
            index += 2;
            continue;
        }

        if (text[index] === '/') {
            const nameStart = index + 1;
            let cursor = nameStart;
            while (
                cursor < text.length &&
                text[cursor] !== '/' &&
                !isWhitespaceCharacter(text[cursor])
            ) {
                cursor++;
            }
            const name = text.slice(nameStart, cursor);
            if (name) {
                result += `/${renames.get(name) || name}`;
                index = cursor;
                continue;
            }
            result += '/';
            index += 1;
            continue;
        }

        result += text[index];
        index += 1;
    }

    return result;
}

/**
 * Rewrite glyph names inside a glyph_stack string.
 * Segments look like `glyph@drawing` or `compIndex:glyph@drawing`.
 */
export function parseGlyphStackSegment(
    segment: string
): { prefix: string; glyphName: string; drawingId: string } | null {
    let prefix = '';
    let rest = segment;
    const colonIndex = segment.indexOf(':');
    if (colonIndex > 0 && !segment.slice(0, colonIndex).includes('@')) {
        prefix = segment.slice(0, colonIndex + 1);
        rest = segment.slice(colonIndex + 1);
    }
    const atIndex = rest.lastIndexOf('@');
    if (atIndex <= 0) {
        return null;
    }
    return {
        prefix,
        glyphName: rest.slice(0, atIndex),
        drawingId: rest.slice(atIndex + 1)
    };
}

function rewriteGlyphNameForRenames(
    glyphName: string,
    renames: ReadonlyMap<string, string>
): string {
    const direct = renames.get(glyphName);
    if (direct) {
        return direct;
    }
    const fv = parseFeatureVariationGlyphName(glyphName);
    if (fv) {
        const renamedBase = renames.get(fv.baseName);
        if (renamedBase) {
            return formatFeatureVariationGlyphName(renamedBase, fv.index);
        }
    }
    return glyphName;
}

export function rewriteGlyphStackForGlyphRenames(
    stack: string,
    renames: ReadonlyMap<string, string>
): string {
    if (!stack || renames.size === 0) {
        return stack;
    }

    return stack
        .split('>')
        .map((segment) => {
            const parsed = parseGlyphStackSegment(segment);
            if (!parsed) {
                return segment;
            }
            return `${parsed.prefix}${rewriteGlyphNameForRenames(parsed.glyphName, renames)}@${parsed.drawingId}`;
        })
        .join('>');
}

/**
 * Update live editor text buffer + glyph stack after a rename commits.
 */
export function applyGlyphRenameUiContext(
    renames: ReadonlyMap<string, string>
): void {
    if (renames.size === 0) {
        return;
    }

    const canvas = window.glyphCanvas;
    const textRun = canvas?.textRunEditor;
    if (textRun) {
        const currentText = textRun.textBuffer || '';
        const nextText = rewriteTextBufferForGlyphRenames(currentText, renames);
        if (nextText !== currentText) {
            textRun.setTextBuffer(nextText);
        } else {
            textRun.shapeText();
            // Keep the editing subset/compile in sync with renamed names even
            // when the raw buffer string did not change.
            textRun.call('textchanged', { programmatic: true });
        }
    }

    const outlineEditor = canvas?.outlineEditor;
    outlineEditor?.applyGlyphRenamesToFeatureVariationContext?.(renames);
    if (!outlineEditor?.glyphStack) {
        return;
    }

    const nextStack = rewriteGlyphStackForGlyphRenames(
        outlineEditor.glyphStack,
        renames
    );
    if (nextStack === outlineEditor.glyphStack) {
        return;
    }

    outlineEditor.glyphStack = nextStack;
    const parsed = outlineEditor.parseGlyphStack();
    if (parsed.length > 0) {
        outlineEditor.currentGlyphName = parsed[parsed.length - 1].glyphName;
    }
    if (window.stateManager) {
        window.stateManager.editor_glyph_stack = nextStack;
    }
    window.dispatchEvent(
        new CustomEvent('glyphStackChanged', {
            detail: { glyphStack: nextStack }
        })
    );
    outlineEditor.onGlyphSelected?.();
    if (typeof canvas?.doUIUpdateAsync === 'function') {
        void canvas.doUIUpdateAsync();
    } else {
        canvas?.doUIUpdate?.();
    }
}
