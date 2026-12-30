/**
 * Tells the author of a structural edit that a simultaneous one replaced it,
 * and lets them copy the lost outline (CT-95). `structural-edit-watch.ts`
 * finds the lost edits; one notice stands for one commit, or for several
 * whose losses came in together, such as after working offline.
 *
 * Main finds the lost edits of its linked windows too. The window whose user
 * made the edit shows it; main keeps it until that window closes, and shows
 * it then if the user hasn’t read it there.
 */
import { queueCanvasRefreshFromCommittedModel } from './change-bridge-init';
import {
    GLYPHS_COMPONENT_ALIGNMENT_KEY,
    type Drawing,
    type Font,
    type Glyph
} from './babelfont-model';
import {
    buildGlyphsClipboardDocument,
    buildSelectionClipboardDocument,
    serializeComponentForClipboard,
    serializeDrawingForClipboard,
    serializeFontMastersForClipboard,
    serializeGlyphForClipboard,
    serializePathForClipboard,
    writeClipboardDocumentAsync,
    type CounterpunchClipboardDocument
} from './clipboard';
import type {
    PasteClipboardStation,
    PasteGlyph,
    PasteGlyphDrawing
} from './clipboard/json';
import type { PasteComponent, PastePath } from './clipboard/types';
import { reportError, showNotice, type Notice } from './font-windows/dialogs';
import { reportRefusedEdit } from './glyph-canvas/edit-refusal-notice';
import { flushPendingEdits } from './pending-edits';
import {
    combineEdits,
    writeCombinedEdits,
    type CombinedEdits
} from './structural-edit-combine';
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
/** Losses that follow each other faster than this share a notice. */
const TOGETHER_MS = 3000;
/** Glyphs that “Show” sets in its tab. */
const MAX_SHOWN_GLYPHS = 50;
const COMBINE_LABEL = 'Combine';
const COPY_LABEL = 'Copy my outline';
const COPIED_MS = 2000;

export type LostEdit = LostStructuralEdit & {
    stationName: string | null;
    /**
     * Its drawing, all but the outline, and the font’s stations when the
     * edit was lost: the drawing, or the font, may be gone when the user
     * copies the outline. Null when it was gone already; no `stationId` for
     * a free drawing.
     */
    frame: {
        drawing: PasteGlyphDrawing;
        stationId: string | null;
        stations: PasteClipboardStation[];
    } | null;
};

type AssessedEdits = Pick<CombinedEdits, 'drawings'> & {
    /** Names the drawings of the glyph that got different edits. */
    apart: string;
};

type OpenNotice = {
    edits: LostEdit[];
    /** By document; as it was when an edit of the glyph was last lost. */
    combined: Map<string, AssessedEdits>;
    notice: Notice;
    addedAt: number;
};

let openNotices: OpenNotice[] = [];
let keptForLinkedWindows: LostEdit[] = [];
let readEdits: string[] = [];

const editKey = (edit: LostEdit): string =>
    `${edit.documentId} ${itemKey(edit.item)}`;

const currentFont = (): Font | null => window.currentFontModel ?? null;

const idOf = (edit: LostEdit): string => edit.documentId.slice('glyph:'.length);

/** By id: the glyph may have another name by now, or another its name. */
function findGlyph(edit: LostEdit, font = currentFont()): Glyph | undefined {
    const names = [
        window.patchSyncEngine?.glyphNameForId?.(idOf(edit)),
        edit.glyphName
    ];
    for (const name of names) {
        const glyph = name ? font?.findGlyph(name) : undefined;
        if (glyph?.id === idOf(edit)) return glyph;
    }
    return undefined;
}

const findDrawing = (edit: LostEdit): Drawing | undefined =>
    findGlyph(edit)?.drawings?.find(({ id }) => id === edit.drawingId);

/** Stations by id, each with its place in the font. */
const placesOf = (stations: readonly { id: string }[]): Map<string, number> =>
    new Map(stations.map(({ id }, index) => [id, index]));

function frameOf(drawing: Drawing | undefined): LostEdit['frame'] {
    const font = currentFont();
    if (!font || !drawing) return null;
    const stations = serializeFontMastersForClipboard(font);
    const serialized = serializeDrawingForClipboard(
        drawing,
        placesOf(stations)
    );
    if (!serialized) return null;
    const { station } = drawing;
    return {
        drawing: { ...serialized, paths: [], components: [] },
        stationId: (station && 'master' in station && station.master) || null,
        stations
    };
}

function listed(names: string[], last = ', '): string {
    if (names.length <= MAX_NAMES)
        return [names.slice(0, -1).join(', '), ...names.slice(-1)]
            .filter(Boolean)
            .join(last);
    const shown = names.slice(0, MAX_NAMES - 1);
    return `${shown.join(', ')} and ${names.length - shown.length} more`;
}

/** The drawings of `edits`, by glyph. */
function namesOf(edits: readonly LostEdit[]): string {
    const stationsByGlyph = new Map<string, Set<string>>();
    for (const { glyphName, stationName } of edits) {
        const stations = stationsByGlyph.get(glyphName) ?? new Set();
        if (stationName) stations.add(stationName);
        stationsByGlyph.set(glyphName, stations);
    }
    return listed(
        [...stationsByGlyph].map(([name, stations]) =>
            stations.size ? `‘${name}’ (${listed([...stations])})` : `‘${name}’`
        )
    );
}

/** Points moved, no structural edit: there is nothing to combine. */
const isMove = ({ cause }: LostEdit): boolean =>
    cause === 'moved-points-removed';

/** The notice for lost edits that came in together. */
export function lostEditMessage(edits: readonly LostEdit[]): string {
    const isDeleted = ({ cause }: LostEdit): boolean =>
        cause === 'drawing-deleted' || cause === 'drawing-recreated';
    const subject = `Your change to ${namesOf(edits)}`;
    if (edits.every(isDeleted))
        return edits.length > 1
            ? `${subject} was lost because the drawings were deleted at the same time.`
            : `${subject} was lost because the drawing was deleted at the same time.`;
    if (edits.every(isMove))
        return `Points you moved in ${namesOf(edits)} are gone, because a collaborator changed the outline at the same time.`;
    if (edits.every(({ cause }) => cause === 'own-window'))
        return `${subject} was replaced by a simultaneous edit in another of your windows.`;
    if (edits.every(({ cause }) => cause === 'collaborator'))
        return `${subject} was replaced by a collaborator’s simultaneous edit.`;
    return `${subject} was replaced by simultaneous edits.`;
}

/** The structural edits of one glyph. */
const editsOf = (edits: readonly LostEdit[], documentId: string): LostEdit[] =>
    edits.filter((edit) => edit.documentId === documentId && !isMove(edit));

/** Looks again at what the lost edits of one glyph and those that stand give. */
function assess({ edits, combined }: OpenNotice, documentId: string): void {
    const lost = editsOf(edits, documentId);
    if (!lost.length) {
        combined.delete(documentId);
        return;
    }
    const { drawings, apart } = combineEdits(lost);
    combined.set(documentId, { drawings, apart: apartMessage(lost[0], apart) });
}

function apartMessage(edit: LostEdit, apart: readonly string[]): string {
    if (!apart.length) return '';
    const glyph = findGlyph(edit);
    const names = (glyph?.drawings ?? [])
        .filter(({ id }) => id && apart.includes(id))
        .map((drawing) => drawing.getComputedName());
    return names.length
        ? ` In ‘${glyph!.name}’, ${listed(names, ' and ')} no longer fit each other.`
        : '';
}

const noticeMessage = ({ edits, combined }: OpenNotice): string =>
    [
        lostEditMessage(edits),
        ...[...combined.values()].map(({ apart }) => apart)
    ].join('');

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

type LostEditCopy = {
    document: CounterpunchClipboardDocument;
    paths: PastePath[];
    /** Those whose outline is not in it. */
    leftOut: LostEdit[];
};

const hasOutline = ({ shapes }: LostEdit): boolean => !!shapes?.length;

/** One outline, to paste into a drawing. */
function selectionCopy(edits: readonly LostEdit[]): LostEditCopy | null {
    const edit = edits.find(hasOutline);
    if (!edit) return null;
    const shapes = lostShapes(edit);
    const document = buildSelectionClipboardDocument({
        glyphName: edit.glyphName,
        layerId: edit.drawingId,
        ...shapes,
        anchors: [],
        guides: []
    });
    return (
        document && {
            document,
            paths: shapes.paths,
            leftOut: edits.filter((other) => other !== edit)
        }
    );
}

/**
 * What “Copy my outline” copies: the outline of one drawing, to paste into
 * it, or whole glyphs with the lost outlines in place of the present ones. A
 * drawing that is gone comes back in its glyph at its station.
 */
export function lostEditClipboardDocument(
    edits: readonly LostEdit[]
): LostEditCopy | null {
    if (edits.filter(({ shapes }) => shapes !== null).length < 2)
        return selectionCopy(edits);
    const font = currentFont();
    const isFontOpen = edits.some((edit) => findGlyph(edit, font));
    const stations =
        font && isFontOpen
            ? serializeFontMastersForClipboard(font)
            : (edits.find(({ frame }) => frame)?.frame?.stations ?? []);
    const places = placesOf(stations);
    const paths: PastePath[] = [];
    const glyphs = new Map<string, PasteGlyph>();
    const leftOut = edits.filter((edit) => {
        if (!edit.shapes) return true;
        const present = glyphs.get(edit.documentId);
        const glyph = findGlyph(edit, font);
        const pasted =
            present ??
            (glyph
                ? serializeGlyphForClipboard(glyph)
                : { name: edit.glyphName, layers: [] });
        let drawing = [
            ...pasted.layers,
            ...(pasted.featureVariations ?? []).flatMap(({ layers }) => layers)
        ].find(({ layerId }) => layerId === edit.drawingId);
        if (!drawing) {
            const { frame } = edit;
            if (!frame) return true;
            drawing = { ...frame.drawing };
            if (drawing.master.type !== 'FreeFloating') {
                const place = places.get(frame.stationId ?? '');
                if (place === undefined) return true;
                drawing.master = { ...drawing.master, masterIndex: place };
            }
            pasted.layers.push(drawing);
        }
        Object.assign(drawing, lostShapes(edit));
        paths.push(...drawing.paths);
        glyphs.set(edit.documentId, pasted);
        return false;
    });
    const document = buildGlyphsClipboardDocument(
        [...glyphs.values()],
        stations
    );
    return document ? { document, paths, leftOut } : selectionCopy(edits);
}

async function copyLostEdits(
    edits: readonly LostEdit[],
    button: HTMLButtonElement
): Promise<void> {
    const copied = lostEditClipboardDocument(edits);
    const written =
        copied !== null &&
        (await writeClipboardDocumentAsync(copied.document, copied.paths));
    if (!written) {
        showNotice('The outline couldn’t be copied to the clipboard.');
        return;
    }
    button.textContent = 'Copied';
    setTimeout(() => (button.textContent = COPY_LABEL), COPIED_MS);
    if (copied.leftOut.length)
        showNotice(
            `The outline of ${namesOf(copied.leftOut)} isn’t in the copy. It can’t be rebuilt any more, or its station is gone.`
        );
}

/**
 * Sets the glyphs in a tab that the font doesn’t keep, and opens the first
 * lost drawing.
 */
async function showLostEdit(edits: readonly LostEdit[]): Promise<void> {
    const edit = edits.find((candidate) => findDrawing(candidate));
    const canvas = window.glyphCanvas;
    if (!edit || !canvas?.editorTabs) {
        showNotice('This drawing is no longer in the font.');
        return;
    }
    window.focusView?.('view-editor');
    if (canvas.outlineEditor.active) canvas.exitGlyphEditMode();
    const nameOf = (other: LostEdit): string => findGlyph(other)!.name;
    const names = new Set([
        nameOf(edit),
        ...edits.filter((other) => findDrawing(other)).map(nameOf)
    ]);
    const shown = [...names].slice(0, MAX_SHOWN_GLYPHS);
    canvas.editorTabs.openTemporaryTab(
        shown.map((name) => `/${name} `).join('')
    );
    const isShaped = (): boolean =>
        canvas.textRunEditor?.shapedGlyphs[0]?.explicitGlyphName === shown[0];
    if (!(await waitForCondition(isShaped, GLYPH_READY_TIMEOUT_MS))) return;
    await canvas.textRunEditor!.selectGlyphByIndex(0);
    const drawing = findDrawing(edit);
    if (drawing && canvas.outlineEditor.active)
        await canvas.outlineEditor.selectDrawing(drawing);
}

/** Puts the lost edits back beside those that replaced them, glyph by glyph. */
async function combineLostEdits(open: OpenNotice): Promise<void> {
    try {
        await flushPendingEdits();
    } catch (error) {
        reportError(error);
        return;
    }
    let isWritten = false;
    try {
        for (const documentId of [...open.combined.keys()]) {
            assess(open, documentId);
            const lost = editsOf(open.edits, documentId);
            const drawings = open.combined.get(documentId)?.drawings;
            const glyph = lost.length ? findGlyph(lost[0]) : undefined;
            if (!glyph || !drawings?.length) continue;
            writeCombinedEdits(glyph, drawings);
            isWritten = true;
            markRead(lost);
            open.edits = open.edits.filter((edit) => !lost.includes(edit));
            assess(open, documentId);
        }
    } catch (error) {
        reportRefusedEdit(error);
        return;
    } finally {
        if (isWritten) void queueCanvasRefreshFromCommittedModel();
        if (open.edits.length) open.notice.setMessage(noticeMessage(open));
        else closeNotice(open);
    }
    if (!isWritten)
        showNotice(
            'The two edits can’t be combined any more, because the drawings have changed since.'
        );
}

function markRead(edits: readonly LostEdit[]): void {
    readEdits = [...readEdits, ...edits.map(editKey)].slice(-MAX_KEPT_EDITS);
}

function closeNotice(closed: OpenNotice): void {
    closed.notice.close();
    openNotices = openNotices.filter((open) => open !== closed);
}

/** A newer edit that was built on a lost one stands for it. */
function dropSuperseded(newer: LostEdit): void {
    for (const open of openNotices) {
        const left = open.edits.filter(
            (edit) =>
                edit.documentId !== newer.documentId ||
                !itemInRanges(edit.item, newer.lost)
        );
        if (left.length === open.edits.length) continue;
        open.edits = left;
        assess(open, newer.documentId);
        if (left.length) open.notice.setMessage(noticeMessage(open));
        else closeNotice(open);
    }
}

/** The notice `edit` joins: its commit’s, or one that just came up. */
function noticeFor(edit: LostEdit): OpenNotice | undefined {
    const sameCommit = openNotices.find(({ edits }) =>
        edits.some(({ commitId }) => commitId === edit.commitId)
    );
    if (sameCommit) return sameCommit;
    // “Copy my outline” holds one outline per drawing.
    const hasDrawing = ({ edits }: OpenNotice): boolean =>
        edits.some(
            ({ documentId, drawingId }) =>
                documentId === edit.documentId && drawingId === edit.drawingId
        );
    return openNotices.find(
        (open) => Date.now() - open.addedAt < TOGETHER_MS && !hasDrawing(open)
    );
}

function showLostEditNotice(edit: LostEdit): void {
    dropSuperseded(edit);
    const open = noticeFor(edit);
    if (open) {
        open.edits.push(edit);
        open.addedAt = Date.now();
        assess(open, edit.documentId);
        open.notice.setMessage(noticeMessage(open));
        return;
    }
    const added = {
        edits: [edit],
        combined: new Map<string, AssessedEdits>(),
        addedAt: Date.now()
    } as OpenNotice;
    assess(added, edit.documentId);
    added.notice = showNotice(
        noticeMessage(added),
        [
            {
                label: COMBINE_LABEL,
                keepsNotice: true,
                isAvailable: () =>
                    [...added.combined.values()].some(
                        ({ drawings }) => drawings?.length
                    ),
                run: () => void combineLostEdits(added)
            },
            {
                label: COPY_LABEL,
                keepsNotice: true,
                isAvailable: () => added.edits.some(hasOutline),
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
            openNotices = openNotices.filter((other) => other !== added);
        }
    );
    openNotices.push(added);
}

function onStructuralEditLost(event: Event): void {
    const lost = (event as CustomEvent<LostStructuralEdit>).detail;
    const edit: LostEdit = { ...lost, stationName: null, frame: null };
    // Read now: a deleted drawing is about to leave the model.
    const drawing = findDrawing(edit);
    edit.stationName = drawing?.getComputedName() ?? null;
    edit.frame = frameOf(drawing);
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
    window.addEventListener('moved-points-removed', onStructuralEditLost);
}
