/**
 * Several windows change one drawing at once, the way people do: through the
 * canvas, without waiting for each other (CT-95, CT-101).
 *
 * Three parts, none of which needs Playwright, so a Jest test runs them on
 * real engines (`structural-burst.test.js`):
 *
 * - `planStructuralBurst` makes the rounds of a seed. An action names its
 *   target as a fraction of what the window then has, so a plan is the same in
 *   every run, whatever arrives when.
 * - `installStructuralBurst` runs in a page. It makes the edits and notes
 *   every write of its own window to the glyph’s document, with the structure
 *   it was written over, and every loss the window reports.
 * - `checkStructuralBurst` judges the notes of all windows. It asks nothing of
 *   the code that finds lost edits, so it can tell when that is wrong.
 */
import { makeSeededRandom } from './seeded-random';

export const BURST_STRUCTURES = [
    'insert-point',
    'delete-point',
    'delete-contour',
    'add-contour',
    'reverse',
    'start-point',
    'z-order'
] as const;
export const BURST_MOVES = [
    'move-point',
    'move-component',
    'move-anchor'
] as const;

export type BurstAction = {
    kind:
        | (typeof BURST_STRUCTURES)[number]
        | (typeof BURST_MOVES)[number]
        | 'undo';
    /** In [0, 1): which of the possible targets, and how. */
    target: number;
    how: number;
};

export type BurstWindowName = 'M' | 'L1' | 'O2' | 'I' | 'L2';

export type BurstRound = {
    name: string;
    /** What each window does, one after the other, all windows at once. */
    actions: Partial<Record<BurstWindowName, BurstAction[]>>;
    /** Edits offline and comes back once everyone is done. */
    offline?: 'I';
    /** Edits offline, closes with the edits unsent, and opens again. */
    reloads?: 'O2';
};

type ItemWrite = {
    drawing: string;
    part: 'node' | 'shape' | 'anchor';
    id: string;
    /** Null when the item is new. */
    from: string | null;
    to: string;
};
type StructureWrite = {
    drawing: string;
    /** The entry, as `client:clock`, and the one it was written over. */
    item: string;
    base: string | null;
    structure: string;
    baseStructure: string | null;
};
/** One transaction of a window on the glyph’s document. */
export type BurstWrite = {
    at: number;
    window: string;
    /** Its client, the clock after it, and what of the others it had seen. */
    client: number;
    clock: number;
    seen: Record<string, number>;
    action: string;
    kind: BurstAction['kind'] | null;
    /** Ids the action was to move or to remove, at the drawing it shows. */
    targets: string[];
    structures: StructureWrite[];
    items: ItemWrite[];
};
/** A lost edit the window reported, or left unreported with a reason. */
export type BurstLoss = {
    window: string;
    /** Shown in this window; main also hears of its linked window’s. */
    isShown: boolean;
    reason: string | null;
    drawing: string | null;
    item: string;
    common: string | null;
    lost: Array<[number, number, number]>;
    /** The drawing’s entry and structure when the loss was found. */
    current: { item: string; structure: string } | null;
};
type StoredDrawing = {
    item: string;
    structure: string;
    nodes: Record<string, string>;
    shapes: Record<string, string>;
    anchors: Record<string, string>;
};
export type BurstState = {
    /** Clocks by client: equal ones hold the same edits. */
    clocks: string;
    drawings: Record<string, StoredDrawing>;
    /** Unsent or unfinished work, null when there is none. */
    busy: string | null;
    /** Where the model or the canvas differs from the document. */
    drift: string[];
    /** Texts of the open “Your change to …” notices. */
    notices: string[];
};
export type BurstNotes = {
    writes: BurstWrite[];
    losses: BurstLoss[];
    problems: string[];
};

export type StructuralBurstWindow = {
    act(action: BurstAction): Promise<string>;
    /** Notes what `run` writes as `kind`’s; `act` for edits of its own. */
    noteAs(
        kind: BurstAction['kind'],
        run: (aimAt: (ids: string[]) => void) => Promise<string | null>
    ): Promise<string>;
    state(): BurstState;
    /** What was noted since the last call. */
    takeNotes(): BurstNotes;
    dismissNotices(): void;
};

/** The rounds of a seed; no random number of the caller’s is used. */
export function planStructuralBurst(seed: number): BurstRound[] {
    const random = makeSeededRandom((seed ^ 0x5bd1e995) >>> 0);
    // The first numbers of near seeds are alike.
    for (let skipped = 0; skipped < 8; skipped += 1) random();
    const pick = <T>(items: readonly T[]): T =>
        items[Math.floor(random() * items.length)];
    const make = (kind: BurstAction['kind']): BurstAction => ({
        kind,
        target: random(),
        how: random()
    });
    const structure = () => make(pick(BURST_STRUCTURES));
    const move = () => make(pick(BURST_MOVES));
    const undo = () => make('undo');
    return [
        {
            name: 'structure against structure',
            actions: {
                M: [structure(), move(), structure()],
                L1: [structure(), move()],
                O2: [structure(), structure(), move()],
                I: [structure(), move(), structure()],
                L2: [move(), structure()]
            }
        },
        {
            name: 'undo by two people while others edit',
            actions: {
                M: [structure(), undo(), move()],
                L1: [move(), move()],
                O2: [move(), structure(), move()],
                I: [structure(), undo(), undo()],
                L2: [move(), move()]
            }
        },
        {
            name: 'structure against moves',
            actions: {
                M: [move(), move()],
                L1: [structure(), structure()],
                O2: [structure(), move()],
                I: [move(), undo(), move()],
                L2: [move(), move()]
            }
        },
        {
            name: 'one side offline',
            offline: 'I',
            actions: {
                M: [structure(), move()],
                L1: [move(), structure()],
                O2: [structure(), move()],
                I: [structure(), move(), structure()],
                L2: [move(), structure()]
            }
        },
        {
            name: 'a reload with unsent edits',
            reloads: 'O2',
            actions: {
                M: [move(), structure()],
                L1: [move()],
                O2: [structure(), move(), structure()],
                I: [structure(), undo(), move()],
                L2: [structure()]
            }
        }
    ];
}

export const describeBurstAction = ({ kind, target, how }: BurstAction) =>
    kind === 'undo' ? kind : `${kind}(${target.toFixed(3)}, ${how.toFixed(3)})`;

/** Runs in a page before the app: losses come in while the font opens. */
export function keepEarlyLosses(): void {
    const early: Event[] = [];
    (window as any).__earlyStructuralLosses = early;
    window.addEventListener('structural-edit-lost', (event) =>
        early.push(event)
    );
}

/**
 * Runs in the page, so it can use nothing from this file. `place` of `places`
 * keeps the moves of the windows apart: they share out the items by id.
 */
export function installStructuralBurst({
    windowName,
    glyphName,
    place,
    places,
    isReopened = false
}: {
    windowName: string;
    glyphName: string;
    place: number;
    places: number;
    isReopened?: boolean;
}): void {
    const w = window as any;
    const engine = w.patchSyncEngine;
    const documentId: string | null = engine.glyphDocumentIdForName(glyphName);
    if (!documentId) throw new Error(`no document for ${glyphName}`);
    const keyOf = ([client, clock]: [number, number]) => `${client}:${clock}`;
    const plain = (value: any): any =>
        typeof value?.toJSON === 'function' ? value.toJSON() : value;
    /**
     * Every value in a map by its path, `<id>/<field>` for a field of an
     * item: simultaneous changes to two fields both count.
     */
    const texts = (map: any): Record<string, string> => {
        const found: Array<[string, string]> = [];
        const add = (path: string, value: any) => {
            if (value && typeof value === 'object' && !Array.isArray(value))
                for (const [key, part] of Object.entries(value))
                    add(path ? `${path}/${key}` : key, part);
            else
                found.push([
                    path,
                    typeof value === 'string' ? value : JSON.stringify(value)
                ]);
        };
        add('', plain(map) ?? {});
        // In one order everywhere, to compare.
        return Object.fromEntries(
            found.sort(([left], [right]) => (left < right ? -1 : 1))
        );
    };
    const liveDoc = (): any => engine._docForId(documentId);

    const readDrawings = (doc: any): Record<string, StoredDrawing> => {
        const drawings = doc.getMap('glyph').get('layers');
        const found: Record<string, StoredDrawing> = {};
        const entries: any[] = doc.structureEntries();
        entries.sort((left, right) => (left.drawing < right.drawing ? -1 : 1));
        for (const { drawing, item } of entries) {
            const map = drawings.get(drawing);
            found[drawing] = {
                item: keyOf(item),
                structure: map.get('geometryTopology'),
                nodes: texts(map.get('nodePositionsById')),
                shapes: texts(map.get('shapeDataById')),
                anchors: texts(map.get('anchorsById'))
            };
        }
        return found;
    };
    const readClocks = (doc: any): string => {
        const bytes: Uint8Array = doc.encodeStateVector();
        let at = 0;
        const next = () => {
            let [value, scale] = [0, 1];
            for (;;) {
                const byte = bytes[at++];
                value += (byte & 127) * scale;
                if (byte < 128) return value;
                scale *= 128;
            }
        };
        const clocks: string[] = [];
        for (let left = next(); left > 0; left -= 1)
            clocks.push(`${next()}:${next()}`);
        return clocks.sort().join(' ');
    };

    let notes: BurstNotes = { writes: [], losses: [], problems: [] };
    let doing: Pick<BurstWrite, 'action' | 'kind' | 'targets'> = {
        action: 'none',
        kind: null,
        targets: []
    };
    const trace = (kind: string, detail: Record<string, unknown>) => {
        const log = w.__collabTrace;
        if (!log?.enabled) return;
        log.sequence = (log.sequence ?? 0) + 1;
        log.entries.push({
            sequence: log.sequence,
            at: Math.round(performance.now()),
            kind,
            glyphs: [glyphName],
            detail
        });
    };

    // An undo may be refused because of what a collaborator did since.
    let refusal: string | null = null;
    let hasHeardOthers = isReopened;
    engine.onHistoryReplayProblem(({ kind, reason }: any) => {
        refusal = reason;
        if (kind !== 'blocked')
            notes.problems.push(`${windowName}: undo failed: ${reason}`);
        else if (!hasHeardOthers)
            notes.problems.push(
                `${windowName}: undo refused (${reason}), but nobody else wrote anything`
            );
    });

    // ── What this window writes ──
    const doc = liveDoc();
    let known = readDrawings(doc);
    doc.on('afterTransaction', (change: any) => {
        try {
            const before = known;
            known = readDrawings(doc);
            const own = doc.clientID;
            // Applying what others wrote leaves this window’s clock alone.
            if (
                (change.afterState.get(own) ?? 0) <=
                (change.beforeState.get(own) ?? 0)
            ) {
                hasHeardOthers = true;
                return;
            }
            const write: BurstWrite = {
                at: Date.now(),
                window: windowName,
                client: own,
                clock: change.afterState.get(own),
                seen: Object.fromEntries(change.beforeState),
                ...doing,
                structures: [],
                items: []
            };
            for (const [drawing, now] of Object.entries(known)) {
                const was = before[drawing];
                if (now.item !== was?.item)
                    write.structures.push({
                        drawing,
                        item: now.item,
                        base: was?.item ?? null,
                        structure: now.structure,
                        baseStructure: was?.structure ?? null
                    });
                for (const [part, field] of [
                    ['node', 'nodes'],
                    ['shape', 'shapes'],
                    ['anchor', 'anchors']
                ] as const)
                    for (const [id, to] of Object.entries(now[field])) {
                        const from = was?.[field][id] ?? null;
                        if (from !== to)
                            write.items.push({ drawing, part, id, from, to });
                    }
            }
            if (!write.structures.length && !write.items.length) return;
            notes.writes.push(write);
            trace('burst-write', {
                action: write.action,
                structures: write.structures.map(
                    ({ drawing, item, base }) => `${drawing} ${item} on ${base}`
                ),
                items: write.items.map(
                    ({ drawing, part, id, from, to }) =>
                        `${drawing} ${part} ${id}: ${from} to ${to}`
                )
            });
        } catch (error) {
            notes.problems.push(`${windowName}: noting a write: ${error}`);
        }
    });

    // ── What it says was lost ──
    const noteLoss = (
        loss: Pick<
            BurstLoss,
            'isShown' | 'reason' | 'drawing' | 'item' | 'common' | 'lost'
        >
    ) => {
        const now = loss.drawing && readDrawings(liveDoc())[loss.drawing];
        notes.losses.push({
            window: windowName,
            ...loss,
            current: now ? { item: now.item, structure: now.structure } : null
        });
    };
    const onLost = (event: Event) => {
        const { detail } = event as CustomEvent;
        if (detail.documentId !== documentId) return;
        // Main tells of an edit whose window is gone.
        const isMain = w.windowRole?.isLinkedWindow?.() !== true;
        noteLoss({
            isShown:
                detail.windowId === engine.windowId ||
                (isMain && w.windowSync?.peers?.has(detail.windowId) !== true),
            reason: null,
            drawing: detail.drawingId,
            item: keyOf(detail.item),
            common: null,
            lost: detail.lost
        });
    };
    window.addEventListener('structural-edit-lost', onLost);
    // The reasons are only in the trace, which forgets its oldest entries.
    const noteTraced = ({ kind, glyphs, detail }: any) => {
        if (kind === 'structural-edit-watch-failed')
            notes.problems.push(`${windowName}: ${JSON.stringify(detail)}`);
        if (
            kind === 'structural-edit-loss-suppressed' &&
            glyphs.includes(glyphName)
        )
            noteLoss({ isShown: false, ...detail });
    };
    w.__collabTrace ??= { enabled: true, entries: [] };
    const { entries } = w.__collabTrace;
    const { push } = entries;
    entries.push = (...added: any[]) => {
        for (const entry of added) noteTraced(entry);
        return push.apply(entries, added);
    };
    if (isReopened) {
        // Losses the window told of while it opened, noted by
        // `keepEarlyLosses`. What the drawing was then isn’t known.
        for (const event of w.__earlyStructuralLosses ?? []) onLost(event);
        for (const entry of entries) noteTraced(entry);
        for (const loss of notes.losses) loss.current = null;
    }

    // ── What it does ──
    const canvasOf = () => w.glyphCanvas;
    const editorOf = () => canvasOf().outlineEditor;
    const drawn = () => editorOf().getCurrentDrawingDataFromStack();
    const press = (key: string, shiftKey = false) =>
        editorOf().onKeyDown(
            new KeyboardEvent('keydown', {
                key,
                code: key,
                shiftKey,
                bubbles: true,
                cancelable: true
            })
        );
    const select = (
        nodes: Array<[shape: number, node: number]>,
        components: number[] = [],
        anchors: number[] = []
    ) => {
        const editor = editorOf();
        editor.selectedPoints = nodes.map(([contourIndex, nodeIndex]) => ({
            contourIndex,
            nodeIndex
        }));
        editor.selectedComponents = components;
        editor.selectedAnchors = anchors;
    };
    const at = <T>(items: T[], fraction: number): T | undefined =>
        items[Math.floor(fraction * items.length)];
    /** The items this window moves; any when none is left to it. */
    const share = <T extends { id: string }>(items: T[]): T[] => {
        const own = items.filter(({ id }) => {
            let sum = 0;
            for (const letter of id)
                sum = (sum * 31 + letter.charCodeAt(0)) | 0;
            return Math.abs(sum) % places === place;
        });
        return own.length ? own : items;
    };
    const pathIndexOf = (shape: number) =>
        editorOf().getPathIndexForShapeIndex(shape);
    const menu = (action: string, shape: number, node: number | null) => {
        const editor = editorOf();
        editor.canvasContextMenuTarget = editor.describeContextMenuPath(
            shape,
            pathIndexOf(shape),
            node
        );
        return editor.handleCanvasContextMenuAction(action);
    };

    const actions: Record<
        BurstAction['kind'],
        (target: number, how: number) => Promise<string | null>
    > = {
        'insert-point': async (target) => {
            const { getPathSegmentDescriptors } =
                w.currentFontModel.findGlyph(glyphName).drawings[0].constructor;
            const segment = at(
                drawn().shapes.flatMap((shape: any, index: number) =>
                    shape.nodes
                        ? getPathSegmentDescriptors(shape)
                              .filter(({ type }: any) => type === 'line')
                              .map(({ segmentId }: any) => ({
                                  index,
                                  segmentId
                              }))
                        : []
                ) as Array<{ index: number; segmentId: number }>,
                target
            );
            if (!segment) return null;
            const editor = editorOf();
            editor.hoveredAddPointPreview = {
                shapeIndex: segment.index,
                pathIndex: pathIndexOf(segment.index),
                segmentId: segment.segmentId,
                t: 0.5
            };
            await editor.commitHoveredAddPointPreview(editor.beginCanvasEdit());
            editor.hoveredAddPointPreview = null;
            return `shape ${segment.index} segment ${segment.segmentId}`;
        },
        'delete-point': async (target) => {
            // A curve would take its handles along.
            const node = at(
                drawn().shapes.flatMap((shape: any, index: number) =>
                    shape.nodes?.length > 3 &&
                    shape.nodes.every(
                        ({ nodetype }: any) =>
                            nodetype === 'Line' || nodetype === 'Move'
                    )
                        ? shape.nodes.map(({ id }: any, nodeIndex: number) => ({
                              id,
                              index,
                              nodeIndex
                          }))
                        : []
                ) as Array<{ id: string; index: number; nodeIndex: number }>,
                target
            );
            if (!node) return null;
            doing.targets = [node.id];
            select([[node.index, node.nodeIndex]]);
            await press('Delete');
            return `shape ${node.index} node ${node.nodeIndex}`;
        },
        'delete-contour': async (target) => {
            const { shapes } = drawn();
            const contours = shapes.flatMap((shape: any, index: number) =>
                shape.nodes ? [index] : []
            ) as number[];
            if (contours.length < 4) return null;
            const index = at(contours, target)!;
            const { id, nodes } = shapes[index];
            doing.targets = [id, ...nodes.map((node: any) => node.id)];
            select(nodes.map((_node: any, node: number) => [index, node]));
            await press('Delete');
            return `shape ${index}`;
        },
        'add-contour': async (target, how) => {
            const x = Math.round(target * 900);
            const y = Math.round(how * 600);
            const nodes = [
                [x, y],
                [x + 60, y],
                [x + 60, y + 80],
                [x, y + 80]
            ].map(([x, y]) => ({ x, y, nodetype: 'Line', smooth: false }));
            editorOf().pasteFromParsedClipboard({
                kind: 'selection',
                fragment: {
                    format: 'counterpunch-json',
                    paths: [{ closed: true, nodes }],
                    components: [],
                    anchors: [],
                    guides: [],
                    keepAbsoluteCoords: true
                }
            });
            return `at ${x}, ${y}`;
        },
        'reverse': async (target) => {
            const index = at(
                drawn().shapes.flatMap((shape: any, index: number) =>
                    shape.nodes ? [index] : []
                ) as number[],
                target
            )!;
            await menu('reverse-path-direction', index, null);
            return `shape ${index}`;
        },
        'start-point': async (target) => {
            const node = at(
                drawn().shapes.flatMap((shape: any, index: number) =>
                    shape.nodes && shape.closed !== false
                        ? shape.nodes.flatMap(
                              ({ nodetype }: any, node: number) =>
                                  node > 0 && nodetype !== 'OffCurve'
                                      ? [[index, node]]
                                      : []
                          )
                        : []
                ) as Array<[number, number]>,
                target
            );
            if (!node) return null;
            await menu('set-start-node', ...node);
            return `shape ${node[0]} node ${node[1]}`;
        },
        'z-order': async (target, how) => {
            const { shapes } = drawn();
            const index = Math.floor(target * shapes.length);
            const to = at(['front', 'back', 'forward', 'backward'], how)!;
            select(
                shapes[index].nodes ? [[index, 0]] : [],
                shapes[index].nodes ? [] : [index]
            );
            editorOf().moveSelectedShapes(to);
            return `shape ${index} to ${to}`;
        },
        'move-point': async (target, how) => {
            const node = at(
                share(
                    drawn().shapes.flatMap((shape: any, index: number) =>
                        (shape.nodes ?? []).map(
                            ({ id }: any, nodeIndex: number) => ({
                                id,
                                index,
                                nodeIndex
                            })
                        )
                    ) as Array<{ id: string; index: number; nodeIndex: number }>
                ),
                target
            );
            if (!node) return null;
            // Handles go along with their point, or stay in line with it.
            const { nodes } = drawn().shapes[node.index];
            const near = [-2, -1, 1, 2].map(
                (step) =>
                    nodes[(node.nodeIndex + step + nodes.length) % nodes.length]
            );
            doing.targets = [
                node.id,
                ...near
                    .filter(({ nodetype }) => nodetype === 'OffCurve')
                    .map(({ id }) => id)
            ];
            select([[node.index, node.nodeIndex]]);
            return nudge(how);
        },
        'move-component': async (target, how) => {
            const component = at(
                share(
                    drawn().shapes.flatMap((shape: any, index: number) =>
                        shape.nodes ? [] : [{ id: shape.id, index }]
                    ) as Array<{ id: string; index: number }>
                ),
                target
            );
            if (!component) return null;
            doing.targets = [component.id];
            select([], [component.index]);
            return nudge(how);
        },
        'move-anchor': async (target, how) => {
            // The canvas’s anchors carry no ids.
            const stored =
                readDrawings(liveDoc())[editorOf().selectedDrawingId].anchors;
            const ids = Object.fromEntries(
                Object.entries(stored)
                    .filter(([path]) => path.endsWith('/name'))
                    .map(([path, name]) => [name, path.split('/')[0]])
            );
            const anchor = at(
                share(
                    (drawn().anchors ?? []).map(
                        ({ name }: any, index: number) => ({
                            id: ids[name],
                            index
                        })
                    ) as Array<{ id: string; index: number }>
                ),
                target
            );
            if (!anchor) return null;
            doing.targets = [anchor.id];
            select([], [], [anchor.index]);
            return nudge(how);
        },
        'undo': async () => {
            const drawing = editorOf().selectedDrawingId;
            refusal = null;
            await w.runBridgeUndoRedo('undo', glyphName, glyphName, drawing);
            return refusal ? `refused, ${refusal}` : drawing;
        }
    };
    const nudge = async (how: number): Promise<string> => {
        const keys = ['ArrowUp', 'ArrowDown', 'ArrowRight', 'ArrowLeft'];
        const key = at(keys, how)!;
        const times = 1 + (Math.floor(how * 1000) % 3);
        for (let time = 0; time < times; time += 1) await press(key, true);
        await editorOf().flushPendingKeyboardPreviewCommit();
        return `${doing.targets[0]} ${times} × ${key}`;
    };

    const driver: StructuralBurstWindow = {
        act: ({ kind, target, how }) =>
            driver.noteAs(kind, async () => {
                // As every canvas edit does: see what others did meanwhile.
                if (kind !== 'undo' && !editorOf().beginCanvasEdit())
                    return 'refused';
                return actions[kind](target, how);
            }),
        async noteAs(kind, run) {
            doing = { action: kind, kind, targets: [] };
            const did = await run((ids) => (doing.targets = ids));
            const line = `${kind}: ${did ?? 'nothing to do'}`;
            trace('burst-action', { did: line, targets: doing.targets });
            return line;
        },
        state() {
            const now = liveDoc();
            if (now !== doc)
                notes.problems.push(`${windowName}: its document was replaced`);
            const drawings = readDrawings(now);
            const plugin = w.cloudPlugin;
            const session = plugin?._liveSession;
            const editor = editorOf();
            const busy = [
                plugin?.relayedCloudState?.kind !== 'active' &&
                    session &&
                    plugin.connectionStatus !== 'connected' &&
                    `cloud ${plugin.connectionStatus}`,
                session?.pendingSyncCount &&
                    `${session.pendingSyncCount} unsent`,
                editor.hasPendingKeyboardPreviewCommit() && 'keyboard edit'
            ].filter(Boolean);
            const model = w.currentFontModel.findGlyph(glyphName);
            const drift: string[] = Object.keys(drawings).flatMap((id) => {
                const found = engine.describeStoredDrawingDrift(
                    glyphName,
                    id,
                    model?.findDrawingById(id)
                );
                return found?.difference
                    ? [`${id}: model: ${found.difference}`]
                    : [];
            });
            const onCanvas = drawn();
            const stored = drawings[editor.selectedDrawingId];
            const order = (shapes: any[]) =>
                JSON.stringify(
                    shapes.map((shape) => [
                        shape.id,
                        ...(shape.nodes ?? shape.n ?? []).map(
                            (node: any) => node.id ?? node
                        )
                    ])
                );
            if (editor.currentGlyphName !== glyphName || !onCanvas || !stored)
                drift.push('canvas: another glyph');
            else if (
                order(onCanvas.shapes) !==
                order(JSON.parse(stored.structure).shapes)
            )
                drift.push('canvas: other shapes or nodes');
            else
                for (const { nodes = [] } of onCanvas.shapes)
                    for (const { id, x, y } of nodes)
                        if (stored.nodes[id] !== `${x} ${y}`)
                            drift.push(
                                `canvas: ${id} at ${x} ${y}, not ${stored.nodes[id]}`
                            );
            return {
                clocks: readClocks(now),
                drawings,
                busy: busy.join(', ') || null,
                drift,
                notices: [
                    ...document.querySelectorAll('.font-window-notice > span')
                ]
                    .map(({ textContent }) => textContent ?? '')
                    .filter((text) => text.startsWith('Your change to'))
            };
        },
        takeNotes() {
            const taken = notes;
            notes = { writes: [], losses: [], problems: [] };
            return taken;
        },
        dismissNotices() {
            for (const button of document.querySelectorAll<HTMLElement>(
                '.font-window-notice > .info-popup-close'
            ))
                button.click();
        }
    };
    w.__structuralBurst = driver;
}

type Shape = {
    id: string;
    k: string;
    c?: boolean;
    n?: string[];
    t?: string[];
    s?: boolean[];
};
const shapesOf = (structure: string): Shape[] => JSON.parse(structure).shapes;
const idsOf = (structure: string | null): string[] =>
    structure
        ? shapesOf(structure).flatMap(({ id, n = [] }) => [id, ...n])
        : [];
/** What a structure draws, whatever its shapes and nodes are called. */
const drawnBy = (structure: string): string =>
    JSON.stringify(
        shapesOf(structure).map(({ k, c, t, s }) => ({ k, c, t, s }))
    );
const shapeIds = (structure: string): string[] =>
    shapesOf(structure).map(({ id }) => id);
const contentOf = (structure: string): string =>
    JSON.stringify(shapesOf(structure));

const GROUPS: Record<string, string> = { L1: 'M', L2: 'I' };
/** A main window and its linked window are one person with one history. */
const personOf = (window: string): string => GROUPS[window] ?? window;

const isInRanges = (item: string, ranges: BurstLoss['lost']): boolean => {
    const [client, clock] = item.split(':').map(Number);
    return ranges.some(
        ([owner, start, length]) =>
            owner === client && clock >= start && clock < start + length
    );
};

function firstDifference(left: any, right: any, at = ''): string | null {
    if (left === right) return null;
    if (typeof left !== 'object' || typeof right !== 'object')
        return `${at}: ${left}, not ${right}`;
    for (const key of new Set([...Object.keys(left), ...Object.keys(right)])) {
        const found = firstDifference(
            left[key],
            right[key],
            at ? `${at} ${key}` : key
        );
        if (found) return found;
    }
    return null;
}

/**
 * What is wrong after a round, in words; empty when all is well. `notes` are
 * those of all rounds so far, `states` the windows’ once they agree, and
 * `round` what each window told its user in this round.
 */
export function checkStructuralBurst(
    { writes, losses, problems }: BurstNotes,
    states: Record<string, BurstState>,
    round: { losses: BurstLoss[]; notices: Record<string, string[]> }
): string[] {
    const wrong = [...problems];
    const [[, first]] = Object.entries(states);
    for (const [name, state] of Object.entries(states)) {
        const difference = firstDifference(state.drawings, first.drawings);
        if (difference) wrong.push(`${name} has other drawings: ${difference}`);
        for (const line of state.drift) wrong.push(`${name}: ${line}`);
    }

    // Every drawing can be read, and nothing in it is there twice.
    for (const [drawing, stored] of Object.entries(first.drawings)) {
        const ids = idsOf(stored.structure);
        for (const id of new Set(ids))
            if (ids.indexOf(id) !== ids.lastIndexOf(id))
                wrong.push(`${drawing}: ${id} is there twice`);
        for (const { id, k, n = [] } of shapesOf(stored.structure)) {
            for (const node of n)
                if (!/^-?[\d.]+ -?[\d.]+$/.test(stored.nodes[node] ?? ''))
                    wrong.push(`${drawing}: ${node} has no place`);
            if (k === 'C' && !stored.shapes[`${id}/reference`])
                wrong.push(`${drawing}: component ${id} has no data`);
        }
    }

    // ── Every write does what its action says, and no more ──
    const structures = new Map<
        string,
        StructureWrite & { window: string; write: BurstWrite }
    >();
    for (const write of writes)
        for (const structure of write.structures)
            structures.set(structure.item, {
                ...structure,
                window: write.window,
                write
            });
    const hadSeen = (later: BurstWrite, earlier: BurstWrite) =>
        (later.seen[earlier.client] ?? 0) >= earlier.clock;
    const areSimultaneous = (one: BurstWrite, other: BurstWrite) =>
        one !== other && !hadSeen(one, other) && !hadSeen(other, one);
    /**
     * Of two simultaneous edits a window shows one before the other comes in
     * and wins. Undoing the winner there brings back the first, whosever it
     * was: it was replaced by the edit that is now undone.
     */
    const bringsBackStructure = (
        { drawing, base, structure }: StructureWrite,
        person: string
    ) => {
        const undone = structures.get(base ?? '');
        return (
            !!undone &&
            personOf(undone.window) === person &&
            [...structures.values()].some(
                (other) =>
                    other.drawing === drawing &&
                    areSimultaneous(other.write, undone.write) &&
                    contentOf(other.structure) === contentOf(structure)
            )
        );
    };
    const bringsBackPlace = (
        { drawing, part, id, from, to }: ItemWrite,
        undo: BurstWrite
    ) => {
        const here = (value: string | null) =>
            writes.filter(
                (write) =>
                    hadSeen(undo, write) &&
                    write.items.some(
                        (item) =>
                            item.drawing === drawing &&
                            item.part === part &&
                            item.id === id &&
                            item.to === value
                    )
            );
        return here(from).some(
            (undone) =>
                personOf(undone.window) === personOf(undo.window) &&
                here(to).some((other) => areSimultaneous(other, undone))
        );
    };
    /** By person: the ids their edits removed and added, and old places. */
    const history = new Map<
        string,
        { removed: Set<string>; added: Set<string>; places: Set<string> }
    >();
    const inOrder = [...writes].sort((left, right) => left.at - right.at);
    for (const write of inOrder) {
        const { kind, targets, window } = write;
        const person = personOf(window);
        const own = history.get(person) ?? {
            removed: new Set<string>(),
            added: new Set<string>(),
            places: new Set<string>()
        };
        history.set(person, own);
        const where = `${window}: ${write.action}`;
        for (const changed of write.structures) {
            const { drawing, structure, baseStructure } = changed;
            const [before, after] = [idsOf(baseStructure), idsOf(structure)];
            const removed = before.filter((id) => !after.includes(id));
            const added = after.filter((id) => !before.includes(id));
            const taken = `${where} in ${drawing} removed ${removed.join(', ') || 'nothing'} and added ${added.join(', ') || 'nothing'}`;
            // The other station’s drawing has other ids for the same items.
            const isTarget =
                removed.length === targets.length &&
                (removed.every((id) => targets.includes(id)) ||
                    !targets.some((id) => before.includes(id)));
            const isRight =
                kind === 'undo'
                    ? (removed.every((id) => own.added.has(id)) &&
                          added.every((id) => own.removed.has(id))) ||
                      bringsBackStructure(changed, person)
                    : kind === 'insert-point'
                      ? !removed.length && added.length === 1
                      : kind === 'add-contour'
                        ? !removed.length && added.length === 5
                        : kind === 'delete-point' || kind === 'delete-contour'
                          ? !added.length && isTarget
                          : !removed.length && !added.length;
            if (!isRight) wrong.push(taken);
            for (const id of removed) own.removed.add(id);
            for (const id of added) own.added.add(id);
        }
        for (const item of write.items) {
            const { drawing, part, id, from, to } = item;
            const place = `${drawing} ${part} ${id}`;
            const isRight =
                kind === 'undo'
                    ? own.places.has(`${place} ${to}`) ||
                      bringsBackPlace(item, write)
                    : from === null || targets.includes(id.split('/')[0]);
            if (!isRight)
                wrong.push(`${where} moved ${place} from ${from} to ${to}`);
            if (from !== null) own.places.add(`${place} ${from}`);
        }
    }

    // ── Every move of an item that is still there is there ──
    // Of the writes to one place, any may win that no other write followed.
    const places = new Map<string, Array<{ write: BurstWrite; to: string }>>();
    for (const write of inOrder)
        for (const { drawing, part, id, to } of write.items) {
            const key = `${drawing} ${part} ${id}`;
            places.set(key, [...(places.get(key) ?? []), { write, to }]);
        }
    for (const [key, all] of places) {
        const [drawing, part, id] = key.split(' ');
        const stored = first.drawings[drawing];
        if (!stored) continue;
        if (
            part !== 'anchor' &&
            !idsOf(stored.structure).includes(id.split('/')[0])
        )
            continue;
        const place = stored[`${part}s` as 'nodes' | 'shapes' | 'anchors'][id];
        const last = all.filter(
            ({ write: { client, clock } }) =>
                !all.some(({ write }) => (write.seen[client] ?? 0) >= clock)
        );
        if (!last.some(({ to }) => to === place))
            wrong.push(
                `${key} is at ${place}, not where one of the last writes put it: ${last.map(({ write, to }) => `${write.window} ${write.action}: ${to}`).join('; ')}`
            );
    }

    // ── Every structural edit is kept, or its author knows ──
    const ancestry = (item: string | null | undefined): Set<string> => {
        const found = new Set<string>();
        let at = item;
        while (at) {
            found.add(at);
            at = structures.get(at)?.base;
        }
        return found;
    };
    const kept = new Set(
        Object.values(first.drawings).flatMap(({ item }) => [...ancestry(item)])
    );
    for (const { item, window, drawing } of structures.values()) {
        if (kept.has(item)) continue;
        const isKnown = losses.some(
            (loss) =>
                personOf(loss.window) === personOf(window) &&
                (loss.isShown || loss.reason !== null) &&
                isInRanges(item, loss.lost)
        );
        if (!isKnown)
            wrong.push(
                `${window} lost ${item} in ${drawing} and wasn’t told of it`
            );
    }
    for (const loss of losses) {
        const { item, current, reason, common, window, drawing } = loss;
        const own = structures.get(item);
        if (!own) {
            wrong.push(`${window} lost ${item}, which nobody wrote`);
            continue;
        }
        if (personOf(own.window) !== personOf(window))
            wrong.push(`${window} was told of ${item} by ${own.window}`);
        if (current && ancestry(current.item).has(item))
            wrong.push(
                `${window} was told of ${item} in ${drawing}, which was still there`
            );
        // An edit that isn’t reported must have changed nothing for its author.
        const base = common && structures.get(common)?.structure;
        const builtOn = [...structures.values()].filter((entry) =>
            ancestry(entry.item).has(item)
        );
        const isRemovalInEffect = (): boolean => {
            const before = structures.get(own.base ?? '')?.structure;
            if (!before || !current) return !current;
            const [after, now] = [own.structure, current.structure].map(
                (structure) => new Set(shapeIds(structure))
            );
            return shapeIds(before).every(
                (id) => after.has(id) || !now.has(id)
            );
        };
        const isRight =
            reason === null ||
            (reason === 'nothing-changed' &&
                (!base || contentOf(base) === contentOf(own.structure))) ||
            (reason === 'already-removed' && isRemovalInEffect()) ||
            (reason === 'same-result' &&
                (!current ||
                    builtOn.some(
                        ({ structure }) =>
                            drawnBy(structure) === drawnBy(current.structure)
                    )));
        if (!isRight)
            wrong.push(`${window} wasn’t told of ${item}: ${reason}, wrongly`);
    }
    for (const [window, shown] of Object.entries(round.notices)) {
        const isTold = round.losses.some(
            (loss) => loss.window === window && loss.isShown
        );
        if (shown.length && !isTold)
            wrong.push(`${window} shows “${shown[0]}” without a loss`);
        if (isTold && !shown.length)
            wrong.push(`${window} lost an edit and shows no notice`);
    }
    return [...new Set(wrong)];
}
