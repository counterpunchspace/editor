/**
 * Tells the author of a structural edit that a simultaneous one replaced it,
 * and lets them copy the lost outline (CT-95). `structural-edit-watch.ts`
 * finds the lost edits; one notice stands for one commit.
 *
 * Main finds the lost edits of its linked windows too. The window whose user
 * made the edit shows it; main keeps it until that window closes, and shows
 * it then if the user hasn’t read it there.
 */
import {
    GLYPHS_COMPONENT_ALIGNMENT_KEY,
    type Drawing,
    type Font
} from './babelfont-model';
import {
    buildGlyphsClipboardDocument,
    buildSelectionClipboardDocument,
    serializeComponentForClipboard,
    serializeFontMastersForClipboard,
    serializeGlyphForClipboard,
    serializePathForClipboard,
    writeClipboardDocumentAsync,
    type CounterpunchClipboardDocument
} from './clipboard';
import type { PasteComponent, PastePath } from './clipboard/types';
import { showNotice, type Notice } from './font-windows/dialogs';
import {
    itemInRanges,
    itemKey,
    type LostStructuralEdit
} from './structural-edit-watch';
import { waitForCondition } from './tour-utils';

/** Glyphs, or stations of one glyph, that a notice names. */
const MAX_NAMES = 3;
/** Lost edits kept for linked windows, and read ones remembered. */
const MAX_KEPT_EDITS = 200;
const GLYPH_READY_TIMEOUT_MS = 8000;

export type LostEdit = LostStructuralEdit & { stationName: string | null };

type OpenNotice = { edits: LostEdit[]; notice: Notice };

const openNotices = new Map<string, OpenNotice>();
let keptForLinkedWindows: LostEdit[] = [];
let readEdits: string[] = [];

const editKey = (edit: LostEdit): string =>
    `${edit.documentId} ${itemKey(edit.item)}`;

const currentFont = (): Font | null => window.currentFontModel ?? null;

const findDrawing = (edit: LostEdit): Drawing | undefined =>
    currentFont()
        ?.findGlyph(edit.glyphName)
        ?.drawings?.find(({ id }) => id === edit.drawingId);

function listed(names: string[]): string {
    if (names.length <= MAX_NAMES) return names.join(', ');
    const shown = names.slice(0, MAX_NAMES - 1);
    return `${shown.join(', ')} and ${names.length - shown.length} more`;
}

/** The notice for the lost edits of one commit. */
export function lostEditMessage(edits: readonly LostEdit[]): string {
    const stationsByGlyph = new Map<string, Set<string>>();
    for (const { glyphName, stationName } of edits) {
        const stations = stationsByGlyph.get(glyphName) ?? new Set();
        if (stationName) stations.add(stationName);
        stationsByGlyph.set(glyphName, stations);
    }
    const glyphs = [...stationsByGlyph].map(([name, stations]) =>
        stations.size ? `‘${name}’ (${listed([...stations])})` : `‘${name}’`
    );
    const causes = new Set(edits.map(({ cause }) => cause));
    const subject = `Your change to ${listed(glyphs)}`;
    if (causes.size === 1 && causes.has('own-window'))
        return `${subject} was replaced by a simultaneous edit in another of your windows.`;
    if (causes.size === 1 && causes.has('drawing-deleted'))
        return `${subject} was lost because a collaborator deleted the drawing at the same time.`;
    return `${subject} was replaced by a collaborator’s simultaneous edit.`;
}

function lostShapes(edit: LostEdit): {
    paths: PastePath[];
    components: PasteComponent[];
} {
    const paths: PastePath[] = [];
    const components: PasteComponent[] = [];
    for (const shape of edit.shapes ?? []) {
        if (typeof shape.reference === 'string') {
            const component = shape as Parameters<
                typeof serializeComponentForClipboard
            >[0];
            const alignment = (
                component.format_specific as Record<string, unknown> | undefined
            )?.[GLYPHS_COMPONENT_ALIGNMENT_KEY];
            components.push(
                serializeComponentForClipboard({
                    ...component,
                    automaticAlignment: Number(alignment) === 1
                })
            );
        } else paths.push(serializePathForClipboard(shape));
    }
    return { paths, components };
}

/**
 * What “Copy my outline” copies: the outline of one drawing, to paste into
 * it, or whole glyphs with the lost outlines in place of the present ones.
 */
export function lostEditClipboardDocument(
    edits: readonly LostEdit[]
): { document: CounterpunchClipboardDocument; paths: PastePath[] } | null {
    const copyable = edits.filter(({ shapes }) => shapes !== null);
    if (!copyable.length) return null;
    if (copyable.length === 1) {
        const [edit] = copyable;
        const shapes = lostShapes(edit);
        const document = buildSelectionClipboardDocument({
            glyphName: edit.glyphName,
            layerId: edit.drawingId,
            ...shapes,
            anchors: [],
            guides: []
        });
        return document && { document, paths: shapes.paths };
    }
    const font = currentFont();
    if (!font) return null;
    const names = [...new Set(copyable.map(({ glyphName }) => glyphName))];
    const paths: PastePath[] = [];
    const glyphs = names.flatMap((name) => {
        const glyph = font.findGlyph(name);
        if (!glyph) return [];
        const pasted = serializeGlyphForClipboard(glyph);
        const drawings = [
            ...pasted.layers,
            ...(pasted.featureVariations ?? []).flatMap(({ layers }) => layers)
        ];
        for (const edit of copyable) {
            const drawing = drawings.find(
                ({ layerId }) =>
                    edit.glyphName === name && layerId === edit.drawingId
            );
            if (!drawing) continue;
            Object.assign(drawing, lostShapes(edit));
            paths.push(...drawing.paths);
        }
        return [pasted];
    });
    const document = buildGlyphsClipboardDocument(
        glyphs,
        serializeFontMastersForClipboard(font)
    );
    return document && { document, paths };
}

async function copyLostEdits(
    edits: readonly LostEdit[],
    button: HTMLButtonElement
): Promise<void> {
    const copied = lostEditClipboardDocument(edits);
    const written =
        copied !== null &&
        (await writeClipboardDocumentAsync(copied.document, copied.paths));
    if (written) button.textContent = 'Copied';
    else showNotice('The outline couldn’t be copied to the clipboard.');
}

/** Opens the first lost drawing in a tab that the font doesn’t keep. */
async function showLostEdit(edits: readonly LostEdit[]): Promise<void> {
    const edit = edits.find((candidate) => findDrawing(candidate));
    const canvas = window.glyphCanvas;
    if (!edit || !canvas?.editorTabs) {
        showNotice('This drawing is no longer in the font.');
        return;
    }
    window.focusView?.('view-editor');
    if (canvas.outlineEditor.active) canvas.exitGlyphEditMode();
    canvas.editorTabs.openTemporaryTab(`/${edit.glyphName} `);
    const isShaped = (): boolean =>
        canvas.textRunEditor?.shapedGlyphs[0]?.explicitGlyphName ===
        edit.glyphName;
    if (!(await waitForCondition(isShaped, GLYPH_READY_TIMEOUT_MS))) return;
    await canvas.textRunEditor!.selectGlyphByIndex(0);
    const drawing = findDrawing(edit);
    if (drawing && canvas.outlineEditor.active)
        await canvas.outlineEditor.selectDrawing(drawing);
}

function markRead(edits: readonly LostEdit[]): void {
    readEdits = [...readEdits, ...edits.map(editKey)].slice(-MAX_KEPT_EDITS);
}

/** A newer edit that was built on a lost one stands for it. */
function dropSuperseded(newer: LostEdit): void {
    for (const [commitId, open] of openNotices) {
        const left = open.edits.filter(
            (edit) =>
                edit.documentId !== newer.documentId ||
                !itemInRanges(edit.item, newer.lost)
        );
        if (left.length === open.edits.length) continue;
        if (left.length) {
            open.edits = left;
            open.notice.setMessage(lostEditMessage(left));
        } else {
            open.notice.close();
            openNotices.delete(commitId);
        }
    }
}

function showLostEditNotice(edit: LostEdit): void {
    dropSuperseded(edit);
    const open = openNotices.get(edit.commitId);
    if (open) {
        open.edits.push(edit);
        open.notice.setMessage(lostEditMessage(open.edits));
        return;
    }
    const added: OpenNotice = {
        edits: [edit],
        notice: showNotice(
            lostEditMessage([edit]),
            [
                {
                    label: 'Copy my outline',
                    keepsNotice: true,
                    run: (button) => void copyLostEdits(added.edits, button)
                },
                {
                    label: 'Show',
                    keepsNotice: true,
                    run: () => void showLostEdit(added.edits)
                }
            ],
            () => {
                markRead(added.edits);
                openNotices.delete(edit.commitId);
            }
        )
    };
    openNotices.set(edit.commitId, added);
}

function onStructuralEditLost(event: Event): void {
    const lost = (event as CustomEvent<LostStructuralEdit>).detail;
    const edit: LostEdit = { ...lost, stationName: null };
    // Named now: a deleted drawing is about to leave the model.
    edit.stationName = findDrawing(edit)?.getComputedName() ?? null;
    if (edit.windowId === window.patchSyncEngine?.windowId) {
        showLostEditNotice(edit);
        return;
    }
    if (window.windowRole?.isLinkedWindow?.()) return;
    if (window.windowSync?.peers.has(edit.windowId))
        keptForLinkedWindows = [...keptForLinkedWindows, edit].slice(
            -MAX_KEPT_EDITS
        );
    else showLostEditNotice(edit);
}

/** What a closing linked window tells main: the lost edits its user read. */
export function readLostStructuralEdits(): string[] {
    return readEdits;
}

/** In main: a linked window closed; show what its user hasn’t read there. */
export function showLostEditsOfClosedWindow(
    windowId: string,
    read: readonly string[]
): void {
    const closed = keptForLinkedWindows.filter(
        (edit) => edit.windowId === windowId
    );
    keptForLinkedWindows = keptForLinkedWindows.filter(
        (edit) => edit.windowId !== windowId
    );
    for (const edit of closed)
        if (!read.includes(editKey(edit))) showLostEditNotice(edit);
}

let installed = false;

/** Safe to call more than once. */
export function installStructuralEditNotices(): void {
    if (installed || typeof window === 'undefined') return;
    installed = true;
    window.addEventListener('structural-edit-lost', onStructuralEditLost);
}
