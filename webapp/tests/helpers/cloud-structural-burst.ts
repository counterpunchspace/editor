/**
 * Plays rounds of `structural-burst.ts` in real windows on one cloud font,
 * and checks each once the windows agree.
 */
import fs from 'node:fs';
import { expect, type Page } from '@playwright/test';
import { runFuzzWindowPrep } from './cloud-collab-fuzz';
import { collectBinaryFacts } from './fuzz-binary-checks';
import {
    checkStructuralBurst,
    describeBurstAction,
    installStructuralBurst,
    keepEarlyLosses,
    type BurstNotes,
    type BurstRound,
    type BurstState,
    type BurstWindowName,
    type StructuralBurstWindow
} from './structural-burst';

/** Not in any font the specs open. */
const GLYPH = 'burst';
const TEXT = '\ue0b7';

const ORDER: BurstWindowName[] = ['M', 'L1', 'O2', 'I', 'L2'];

export type StructuralBurstOptions = {
    /** Read anew after a reload, which gives a window another page. */
    windows: () => Array<{ name: string; page: Page; errors: string[] }>;
    rounds: BurstRound[];
    /** A glyph for the component in the drawing. */
    reference: string;
    /** The station whose drawing everyone edits. */
    station: { id: string; wght: number };
    setOffline: (name: BurstWindowName, isOffline: boolean) => Promise<void>;
    /** Opens a closed window again. */
    reopen?: (name: BurstWindowName) => Promise<void>;
    /** Another window on the font as the room has it. */
    openFresh?: () => Promise<Page>;
    record: (line: string) => void;
    /** For the notes of all windows when something is wrong. */
    dumpPath: string;
    /** After a round, while its notices are still open. */
    onSettled?: (round: BurstRound, notes: BurstNotes) => Promise<void>;
};

const inWindow = {
    act: (page: Page, action: Parameters<StructuralBurstWindow['act']>[0]) =>
        page.evaluate(
            (action): Promise<string> =>
                (window as any).__structuralBurst.act(action),
            action
        ),
    state: (page: Page) =>
        page.evaluate((): BurstState =>
            (window as any).__structuralBurst.state()
        ),
    takeNotes: (page: Page) =>
        page.evaluate((): BurstNotes =>
            (window as any).__structuralBurst.takeNotes()
        ),
    /** Editing compiles that were called off or never came. */
    compiles: (page: Page) =>
        page.evaluate((): Array<{ at: number; kind: string; detail: object }> =>
            ((window as any).__collabTrace?.entries ?? []).filter(
                ({ kind }: any) => kind.startsWith('editing-compile-')
            )
        ),
    dismissNotices: (page: Page) =>
        page.evaluate(() => (window as any).__structuralBurst.dismissNotices())
};

/**
 * The compile worker notes this when an outline edit follows a structural
 * one, which cleared its glyph subset: it computes the subset again.
 */
const SUBSET_NOTE =
    '[FontWorker] Subset key changed during outline incremental compile';
/** Said with each undo that a collaborator’s edit rules out. */
const REFUSED_UNDO = 'Skipping undo: a collaborator changed the same data';

/** When each window was ready for the burst, on its own clock. */
const openedAt = new WeakMap<Page, number>();

/** Contours to reverse and cut, a curve, an open path and a component. */
async function addGlyph(page: Page, reference: string): Promise<void> {
    await page.evaluate(
        async ({ name, codepoint, reference }) => {
            const w = window as any;
            const engine = w.patchSyncEngine;
            const font = w.currentFontModel;
            const box = (
                x: number,
                y: number,
                width: number,
                height: number
            ) => [
                [x, y],
                [x + width, y],
                [x + width, y + height],
                [x, y + height]
            ];
            const contours: Array<{ closed: boolean; nodes: any[][] }> = [
                { closed: true, nodes: box(80, 0, 120, 500) },
                {
                    closed: true,
                    nodes: [
                        [400, 0, 'Curve'],
                        [510, 0, 'OffCurve'],
                        [600, 90, 'OffCurve'],
                        [600, 200, 'Curve'],
                        [600, 310, 'OffCurve'],
                        [510, 400, 'OffCurve'],
                        [400, 400, 'Curve'],
                        [290, 400, 'OffCurve'],
                        [200, 310, 'OffCurve'],
                        [200, 200, 'Curve'],
                        [200, 90, 'OffCurve'],
                        [290, 0, 'OffCurve']
                    ]
                },
                {
                    closed: true,
                    nodes: [
                        [650, 0],
                        [900, 20],
                        [950, 200],
                        [800, 420],
                        [660, 300]
                    ]
                },
                {
                    closed: false,
                    nodes: [
                        [100, 600, 'Move'],
                        [300, 640],
                        [500, 610],
                        [700, 690]
                    ]
                },
                { closed: true, nodes: box(760, 560, 140, 90) }
            ];
            // As a script in the editor does it.
            engine.beginTransaction('Add the burst glyph', null, {
                compileChangeSource: 'python',
                compileEditType: null
            });
            try {
                font.addGlyph(name, 'Base');
                const glyph = font.findGlyph(name);
                glyph.codepoints = [codepoint];
                glyph.drawings.forEach((drawing: any, station: number) => {
                    drawing.width = 1000;
                    for (const { closed, nodes } of contours) {
                        const path = drawing.addPath(closed);
                        for (const [x, y, nodetype = 'Line'] of nodes)
                            path.appendNode(
                                x + 7 * station,
                                y,
                                nodetype,
                                false
                            );
                    }
                    drawing.addComponent(reference, {
                        translation: [120, 80],
                        scale: [1, 1],
                        rotation: 0,
                        skew: [0, 0]
                    });
                    drawing.addAnchor(400, 700, 'top');
                    drawing.addAnchor(400, 0, 'bottom');
                    drawing.addAnchor(900, 300, 'exit');
                });
            } finally {
                engine.endTransaction();
            }
            await engine.waitForPendingCloudCommits?.();
        },
        { name: GLYPH, codepoint: TEXT.codePointAt(0)!, reference }
    );
}

async function openGlyph(
    page: Page,
    name: string,
    station: StructuralBurstOptions['station'],
    isReopened = false
): Promise<void> {
    await expect
        .poll(
            () =>
                page.evaluate((glyphName) => {
                    const w = window as any;
                    const id =
                        w.patchSyncEngine?.glyphDocumentIdForName?.(glyphName);
                    return !!id && !!w.currentFontModel?.findGlyph?.(glyphName);
                }, GLYPH),
            { timeout: 30000, message: `${name} has the burst glyph` }
        )
        .toBe(true);
    await expect
        .poll(
            async () =>
                (
                    await runFuzzWindowPrep(page, {
                        openRequest: {
                            text: TEXT,
                            name: GLYPH,
                            location: station.wght,
                            targetStationId: station.id,
                            awaitOpenMs: 1500
                        }
                    })
                ).openedSelected,
            { timeout: 30000, message: `${name} opens the burst glyph` }
        )
        .toBe(station.id);
    await expect
        .poll(
            () =>
                page.evaluate(
                    ([glyphName, stationId]) => {
                        const w = window as any;
                        const shapes = (drawing: any) =>
                            drawing?.shapes?.length ?? null;
                        const stored = shapes(
                            w.patchSyncEngine.readStoredDrawing(
                                glyphName,
                                stationId
                            )
                        );
                        const shown = shapes(
                            w.glyphCanvas.outlineEditor.getCurrentDrawingDataFromStack()
                        );
                        return shown === stored && stored !== null
                            ? 'as stored'
                            : `${shown} shapes, not ${stored}`;
                    },
                    [GLYPH, station.id] as const
                ),
            { timeout: 15000, message: `${name} shows the burst glyph` }
        )
        .toBe('as stored');
    openedAt.set(
        page,
        await page.evaluate(() => Math.round(performance.now()))
    );
    await page.evaluate(installStructuralBurst, {
        windowName: name,
        glyphName: GLYPH,
        place: Math.max(0, ORDER.indexOf(name as BurstWindowName)),
        places: ORDER.length,
        isReopened
    });
}

/** Until all windows hold the same edits, and show them. */
async function settle(
    windows: ReturnType<StructuralBurstOptions['windows']>,
    label: string
): Promise<Record<string, BurstState>> {
    const deadline = Date.now() + 90000;
    let agreedAt: number | null = null;
    for (;;) {
        const states = Object.fromEntries(
            await Promise.all(
                windows.map(
                    async ({ name, page }) =>
                        [name, await inWindow.state(page)] as const
                )
            )
        );
        const all = Object.values(states);
        const isAgreed = all.every(
            ({ busy, clocks }) => !busy && clocks === all[0].clocks
        );
        if (isAgreed) {
            // A window repaints a little after its document changed.
            agreedAt ??= Date.now();
            if (
                all.every(({ drift }) => !drift.length) ||
                Date.now() - agreedAt > 15000
            )
                return states;
        } else agreedAt = null;
        if (Date.now() > deadline)
            throw new Error(
                `${label}: the windows don’t agree: ${Object.entries(states)
                    .map(
                        ([name, { busy, clocks }]) =>
                            `${name} ${busy ?? 'idle'} at ${clocks}`
                    )
                    .join('; ')}`
            );
        await new Promise((resolve) => setTimeout(resolve, 100));
    }
}

/** The compiled glyph is the same in every window, and up to date. */
async function checkCompiled(
    windows: ReturnType<StructuralBurstOptions['windows']>,
    wght: number,
    label: string
): Promise<void> {
    const compiled = async (page: Page, isCompiledAnew: boolean) => {
        const { compiledOutlines, error } = await collectBinaryFacts(page, {
            skipBinary: true,
            readOutlines: { text: TEXT, location: { wght } },
            skipFreshCompile: !isCompiledAnew,
            skipSeedHash: true,
            awaitCompileReady: true
        });
        if (error) return { error };
        const { editing, fresh } = compiledOutlines ?? {};
        return isCompiledAnew ? [editing, fresh] : [editing, editing];
    };
    await expect(async () => {
        const [first, ...others] = await Promise.all(
            windows.map(({ page }, index) => compiled(page, index === 0))
        );
        expect(first).toEqual([
            [{ path: expect.stringContaining('M'), advance: 1000 }],
            expect.anything()
        ]);
        const [editing, fresh] = first as unknown[];
        expect(editing, `${label}: the canvas’s font is up to date`).toEqual(
            fresh
        );
        for (const [index, other] of others.entries())
            expect(
                other,
                `${label}: ${windows[index + 1].name} compiles the same`
            ).toEqual([editing, editing]);
    }).toPass({ timeout: 45000, intervals: [100, 250, 500] });
}

/** Once it is in the browser’s store, closing the window can’t lose it. */
async function waitUntilStored(page: Page, name: string): Promise<void> {
    await expect
        .poll(
            () =>
                page.evaluate(() => {
                    const wal = (window as any).cloudPlugin?._liveSession?._wal;
                    return (
                        !!wal &&
                        (wal._unpersisted?.size ?? 0) === 0 &&
                        (wal._activeDbOps ?? 0) === 0 &&
                        (wal.pendingCount ?? 0) > 0
                    );
                }),
            { timeout: 15000, message: `${name}’s unsent edits are stored` }
        )
        .toBe(true);
}

export async function runStructuralBurst(
    options: StructuralBurstOptions
): Promise<BurstNotes> {
    const { windows, rounds, record, station, setOffline } = options;
    const started = Date.now();
    const notes: BurstNotes = { writes: [], losses: [], problems: [] };
    const pageOf = (name: string): Page =>
        windows().find((candidate) => candidate.name === name)!.page;
    const errorsBefore = new Map(
        windows().map(({ errors }) => [errors, errors.length])
    );
    let states: Record<string, BurstState> = {};
    let shown: Record<string, string[]> = {};
    const did: string[] = [];
    const collect = async (name: string) => {
        const taken = await inWindow.takeNotes(pageOf(name));
        notes.writes.push(...taken.writes);
        notes.losses.push(...taken.losses);
        notes.problems.push(...taken.problems);
    };
    try {
        await addGlyph(pageOf('M'), options.reference);
        await Promise.all(
            windows().map(({ name, page }) => openGlyph(page, name, station))
        );
        await settle(windows(), 'before the burst');
        // People edit the glyph once the canvas shows it.
        await checkCompiled(windows(), station.wght, 'before the burst');
        for (const { name } of windows()) await collect(name);
        for (const round of rounds) {
            const label = `burst: ${round.name}`;
            const lossesBefore = notes.losses.length;
            for (const [name, actions] of Object.entries(round.actions))
                record(
                    `${label}: ${name} ${actions.map(describeBurstAction).join(', ')}`
                );
            const away = round.offline ?? round.reloads;
            if (away) await setOffline(away, true);
            try {
                await Promise.all(
                    Object.entries(round.actions).map(
                        async ([name, actions]) => {
                            for (const action of actions) {
                                const line = `${name} ${await inWindow.act(pageOf(name), action)}`;
                                did.push(`${round.name}: ${line}`);
                                record(`${label}: did ${line}`);
                            }
                        }
                    )
                );
                if (round.reloads) {
                    const page = pageOf(round.reloads);
                    await waitUntilStored(page, round.reloads);
                    await collect(round.reloads);
                    await page.context().addInitScript(keepEarlyLosses);
                    record(`${label}: ${round.reloads} closes`);
                    await page.close();
                }
            } finally {
                if (away) await setOffline(away, false);
            }
            if (round.reloads) {
                await options.reopen!(round.reloads);
                await openGlyph(
                    pageOf(round.reloads),
                    round.reloads,
                    station,
                    true
                );
            }
            states = await settle(windows(), label);
            for (const { name } of windows()) await collect(name);
            shown = Object.fromEntries(
                Object.entries(states).map(([name, { notices }]) => [
                    name,
                    notices
                ])
            );
            const losses = notes.losses.slice(lossesBefore);
            const wrong = checkStructuralBurst(notes, states, {
                losses,
                notices: shown
            });
            expect(wrong, `${label}: ${wrong.join('\n')}`).toEqual([]);
            await checkCompiled(windows(), station.wght, label);
            const told = losses.filter(({ isShown }) => isShown);
            record(
                `${label}: settled, ${told.length} edits lost and told of, ${losses.length - told.length} other reports (${Date.now() - started} ms in all)`
            );
            await options.onSettled?.(round, { ...notes, losses });
            for (const { page } of windows())
                await inWindow.dismissNotices(page);
        }
        if (options.openFresh) {
            const page = await options.openFresh();
            await openGlyph(page, 'fresh', station);
            const fresh = [{ name: 'fresh', page, errors: [] }];
            const all = await settle(
                [...windows(), ...fresh],
                'burst: a window opened afterwards'
            );
            expect(
                all.fresh.drawings,
                'burst: the room holds what the windows show'
            ).toEqual(all.M.drawings);
            await page.close();
        }
        for (const { name, errors } of windows()) {
            const said = errors.slice(errorsBefore.get(errors) ?? 0);
            expect(
                said.filter(
                    (error) =>
                        !error.includes(SUBSET_NOTE) &&
                        !error.includes(REFUSED_UNDO)
                ),
                `burst: ${name} threw nothing`
            ).toEqual([]);
            expect(
                said.filter((error) => error.includes(REFUSED_UNDO)).length,
                `burst: ${name} refused no undo without announcing it`
            ).toBeLessThanOrEqual(
                did.filter((line) =>
                    line.includes(`: ${name} undo: refused, collaborator-edit`)
                ).length
            );
        }
        // The canvas’s font never waits in vain for an edit (CT-110).
        for (const { name, page } of windows())
            expect(
                (await inWindow.compiles(page)).filter(
                    ({ at }) => at >= (openedAt.get(page) ?? 0)
                ),
                `burst: ${name} compiled every edit it waited for`
            ).toEqual([]);
        const written = notes.writes.flatMap(({ structures }) => structures);
        record(
            `burst: ${written.length} structures and ${notes.writes.length} edits written in ${Date.now() - started} ms`
        );
        return notes;
    } catch (error) {
        fs.writeFileSync(
            options.dumpPath,
            JSON.stringify({ rounds, did, notes, states, shown }, null, 1)
        );
        record(`burst: everything noted is in ${options.dumpPath}`);
        throw error;
    }
}
