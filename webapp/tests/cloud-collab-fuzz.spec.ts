/**
 * Live cloud fuzz: five windows on one cloud font make seeded random edits,
 * undos and redos, and must agree after every step, down to the outlines and
 * advances of the compiled binary font.
 *
 * Windows: the owner’s main window (M) and its linked window (L1), the owner
 * in a second browser (O2), and the invitee’s main window (I) and its linked
 * window (L2). A main window and its linked windows share one history, so the
 * spec tracks three histories: M+L1, O2 and I+L2.
 *
 * Undo is author-only: a history may only undo or redo its own edits. An undo
 * that would revert anything else is a failure, as is a refused undo of an
 * own edit nobody has touched since.
 *
 * Run with:
 *   CLOUD_COLLAB_FUZZ=1 CLOUD_COLLAB_E2E=1 npx playwright test \
 *     --project=cloud-collab-fuzz
 * FUZZ_SEED (number, or `random`), FUZZ_STEPS and FUZZ_STOP_AT (stop after
 * that step, skip the later phases) repeat or narrow a run; FUZZ_KINDS
 * (comma-separated edit kinds, such as `node-insert,variation`) makes the
 * single steps only those. A failure prints the seed and every step before
 * it. `npm run fuzz:replay -- --seed <n>` runs it as the nightly does.
 */
import fs from 'node:fs';
import { test, expect } from './fixtures';
import { type BrowserContext, type Page } from '@playwright/test';
import {
    focusView,
    waitForCanvasReady,
    waitForFontLoaded,
    waitForOpenSessionReady
} from './helpers/snapshot-helper';
import {
    alignEditorCanvas,
    extractYDocDrawingKeys,
    installCrossWindowTrackersOnContext,
    installEditingFontCompileTracker,
    openLinkedEditorWindow,
    waitForBridgeReady,
    waitForEditingCompile,
    waitForFullStateSync,
    waitForWindowSyncPeers,
    waitForWindowSyncReady
} from './helpers/change-bridge-cross-window';
import {
    LOCAL_EDITOR_ORIGIN,
    LOCAL_ROOM_ORIGIN,
    LOCAL_WEBSITE_ORIGIN,
    attachCloudCollabCookies,
    bootstrapCloudCollabSession,
    cleanupCloudCollabUsers,
    makeCloudCollabEmails
} from './helpers/cloud-collab-session';
import {
    assertServiceReachable,
    collectPageErrors,
    editorHrefWithTestMode,
    gotoEditorPage,
    overviewTileDigest,
    overviewTileState,
    paintOverviewTiles,
    saveCurrentFontToCloud,
    waitForCloudLiveIdle,
    recordCloudRoomTraffic,
    roomTrafficQuietSignature,
    settledRoomTrafficStart,
    markCloudRoomTraffic,
    summarizeRoomTraffic,
    fontRoomDocumentIds,
    readRoomCounters,
    readWindowCollabWorkAndMeta,
    settleLiveAndReadWindowCollabWorkAndMeta,
    describeStaleTiles,
    diffRoomCounters,
    expectMinimalRoomTraffic,
    liveGlyphNames,
    unsettledCollabWork,
    type CloudRoomTraffic,
    type RoomCounters,
    type WindowCollabWorkAndMeta
} from './helpers/cloud-collab-three-window';
import {
    acceptCloudInviteAndGetEditorHref,
    requestDebugRoomControl
} from './helpers/cloud-collab-e2e';
import {
    type BinaryDigest,
    collectBinaryFacts,
    compareBinaryWithModel,
    confirmEditChanged,
    defaultBinaryNames
} from './helpers/fuzz-binary-checks';
import { makeSeededRandom } from './helpers/seeded-random';
import {
    FUZZ_BASES_WITH_TOP,
    FUZZ_COMPARE_LOCATION,
    FUZZ_COMPOSITES,
    FUZZ_EXTRA_CODEPOINT,
    FUZZ_GLYPHS,
    FUZZ_GROUP_GLYPHS,
    FUZZ_KERN_PAIRS,
    FUZZ_RTL_KERN_PAIRS,
    FUZZ_ROOM_LAYOUT,
    FUZZ_UNICODE_GLYPH,
    FUZZ_MARKS,
    FUZZ_STATIONS,
    FUZZ_TEXT,
    FUZZ_OUTLINE_GLYPHS,
    FUZZ_WIDTH_GLYPHS,
    type FuzzEdit,
    type FuzzStationId,
    type FuzzSnapshot,
    applyFuzzEdit,
    describeFuzzEdit,
    fuzzEditOpenGlyph,
    diagnoseStaleCompile,
    loadFuzzFont,
    openFuzzGlyph,
    runFuzzWindowPrep,
    expectedFontDepsFromSnapshot,
    metricsKeyMismatches,
    onlyMetricsKeyGeometryChanged,
    parseMetricsKey,
    readChangeLogTail,
    readCompiledOutlines,
    readWorkerSeedHash,
    loadCatalogGlyphs,
    readFuzzConvergeState,
    readFuzzSnapshot,
    readModelVsDocuments,
    readCollabTrace,
    formatCollabTrace,
    isExtendedFuzzEdit,
    FUZZ_STRUCTURE_GLYPH,
    FUZZ_COMPONENT_GLYPH,
    FUZZ_NEW_GLYPH_PREFIX,
    FUZZ_EXTRA_FEATURE
} from './helpers/cloud-collab-fuzz';

const SEED =
    process.env.FUZZ_SEED === 'random'
        ? Math.floor(Math.random() * 0x7fffffff)
        : Number(process.env.FUZZ_SEED ?? 20261110);
const STEPS = Number(process.env.FUZZ_STEPS ?? 100);
const PROFILE = process.env.FUZZ_PROFILE === '1';
const STOP_AT = process.env.FUZZ_STOP_AT
    ? Number(process.env.FUZZ_STOP_AT)
    : null;
const FUZZ_KINDS = process.env.FUZZ_KINDS
    ? new Set(process.env.FUZZ_KINDS.split(',').map((kind) => kind.trim()))
    : null;
const KEYED_GLYPHS = new Set(['n', 'm', 'idotless']);
/** Glyphs the fuzz kerns besides the fixture's pairs. */
const FUZZ_PAIR_GLYPHS = ['a', 'o', 'l', 'n', 'm', 'idotless', 'i', 'p', 'q'];

type HistoryGroup = 'owner' | 'owner-second-browser' | 'invitee';
type FuzzWindow = {
    name: string;
    page: Page;
    group: HistoryGroup;
    errors: string[];
};
/** One edit as its history holds it, with the data it changed. */
type HistoryItem = {
    group: HistoryGroup;
    /**
     * Glyph whose history holds the edit; null for font-wide edits undo
     * reaches from any glyph (kerning, groups, Unicode). A name starting
     * with `#` is a surface of its own the fuzz never undoes from (`#feature`
     * for feature code, which has its own history target).
     */
    historyGlyph: string | null;
    /**
     * The glyph edit also changed font-wide data (an automatic alignment
     * toggle can write kerning groups): undo reaches it from any glyph.
     */
    fontWide?: boolean;
    /**
     * Glyph-scoped (`undoScope === 'glyph'`) canvas edit (e.g. `glyph-property`
     * on `exported`/`category`/`production_name`): matches every station/drawing
     * of `historyGlyph` in `historyItemMatchesCanvasSurface` (`change-log.ts`).
     */
    glyphWide?: boolean;
    master: FuzzStationId;
    description: string;
    changed: string[];
    before: Record<string, string>;
    after: Record<string, string>;
    /** Step of the edit. */
    step: number;
    undone: boolean;
    /** Step of its latest undo, while undone. */
    undoneAt?: number;
};

/**
 * Every value the fuzz compares, keyed by `<glyph>/<layer>` (every layer:
 * station, free, background and variation drawings), `props:<glyph>`,
 * `kern:<station>`, `kernrtl:<station>`, `cp:<glyph>`, `groups`,
 * `features`, `featureset` and `font:<part>`: one value per glyph layer,
 * station or font part, so an edit to one never makes another look touched.
 */
function flatten(snapshot: FuzzSnapshot): Record<string, string> {
    const values: Record<string, string> = {};
    for (const [name, layers] of Object.entries(snapshot.glyphs)) {
        values[`glyph:${name}`] = JSON.stringify(layers !== null);
        for (const [id, drawing] of Object.entries(
            (layers ?? {}) as Record<string, unknown>
        )) {
            values[`${name}/${id}`] = JSON.stringify(drawing);
        }
        // Layers as a set: windows that built the glyph in a different order
        // (a reopened one, say) list the same layers in another order.
        const props = snapshot.props[name] as
            { layers?: Record<string, unknown> } | null | undefined;
        values[`props:${name}`] = JSON.stringify(
            props
                ? {
                      ...props,
                      layers: Object.fromEntries(
                          Object.entries(props.layers ?? {}).sort(
                              ([left], [right]) => left.localeCompare(right)
                          )
                      )
                  }
                : null
        );
    }
    for (const id of Object.keys(snapshot.kerning)) {
        values[`kern:${id}`] = JSON.stringify(snapshot.kerning[id] ?? {});
        values[`kernrtl:${id}`] = JSON.stringify(snapshot.kerningRtl[id] ?? {});
    }
    for (const [name, codepoints] of Object.entries(snapshot.catalog)) {
        values[`cp:${name}`] = JSON.stringify(codepoints ?? []);
    }
    values.groups = JSON.stringify(snapshot.groups);
    values.features = JSON.stringify(snapshot.features);
    values.featureset = JSON.stringify(snapshot.featureSet);
    values.deps = JSON.stringify(snapshot.deps);
    for (const [part, value] of Object.entries(snapshot.font)) {
        values[`font:${part}`] = JSON.stringify(value);
    }
    return values;
}

/**
 * A layer value without what automatic alignment derives (component
 * positions and width), so a replay that recomposes compares equal to the
 * stored state it restores. The composite check covers those values.
 */
function withoutDerived(value: string | undefined): string | undefined {
    if (!value) {
        return value;
    }
    const drawing = JSON.parse(value);
    const shapes = drawing?.shapes ?? [];
    if (
        !shapes.length ||
        !shapes.every((shape: any) => shape.reference && shape.automatic)
    ) {
        return value;
    }
    return JSON.stringify({
        ...drawing,
        width: null,
        shapes: shapes.map((shape: any) => ({ ...shape, translation: null }))
    });
}

function isAutomaticComposite(value: string | undefined): boolean {
    if (!value) {
        return false;
    }
    const shapes = JSON.parse(value)?.shapes ?? [];
    return (
        shapes.length > 0 &&
        shapes.every((shape: any) => shape.reference && shape.automatic)
    );
}

/**
 * A composite layer value without component placement and width, used when
 * comparing a redo of turning automatic alignment off (whose undo recomposed
 * against updated bases, so redo freezes the current placement rather than
 * the obsolete one captured when alignment was first turned off).
 */
function withoutCompositePlacement(
    value: string | undefined
): string | undefined {
    if (!value) {
        return value;
    }
    const drawing = JSON.parse(value);
    const shapes = drawing?.shapes ?? [];
    if (!shapes.length || !shapes.every((shape: any) => shape.reference)) {
        return value;
    }
    return JSON.stringify({
        ...drawing,
        width: null,
        shapes: shapes.map((shape: any) => ({ ...shape, translation: null }))
    });
}

function compositePlacementKey(value: string | undefined): string | null {
    if (!value) {
        return null;
    }
    const drawing = JSON.parse(value);
    const shapes = drawing?.shapes ?? [];
    if (!shapes.length || !shapes.every((shape: any) => shape.reference)) {
        return null;
    }
    return JSON.stringify({
        width: drawing.width ?? null,
        translations: shapes.map((shape: any) => shape.translation ?? null)
    });
}

/** Keys whose value changed, appeared or disappeared. */
function changedKeys(
    before: Record<string, string>,
    after: Record<string, string>
): string[] {
    return [...new Set([...Object.keys(before), ...Object.keys(after)])].filter(
        (key) => before[key] !== after[key]
    );
}

/**
 * Fails with a named error when an in-page check never returns, so a hang
 * reaches the failure report (and its traces) instead of the test timeout.
 */
function withinTime<T>(
    promise: Promise<T>,
    ms: number,
    what: string
): Promise<T> {
    let timer: ReturnType<typeof setTimeout>;
    return Promise.race([
        promise,
        new Promise<never>((_, reject) => {
            timer = setTimeout(
                () =>
                    reject(new Error(`${what} did not return within ${ms} ms`)),
                ms
            );
        })
    ]).finally(() => clearTimeout(timer));
}

/**
 * Inspects Room Layout 2 kerning shard invariants on a window:
 * - `font-core`'s `masters` array must never carry raw `kerning` or
 *   `kerning_rtl` keys.
 * - `kerning:<bucket>` Y.Doc shards hold all kerning entries for the requested
 *   station IDs (and zero orphaned keys after station removal/undo).
 */
async function inspectLayout2KerningShards(
    page: Page,
    targetIds: string[]
): Promise<{
    hasLayout2: boolean;
    leakedCoreMasters: string[];
    shardKeysByStation: Record<string, string[]>;
}> {
    return page.evaluate((ids) => {
        const w = window as any;
        const engine = w.patchSyncEngine;
        const layout = engine?.roomLayout ?? null;
        const rawMasters: any[] =
            engine?.fontMap?.get?.('masters')?.toJSON?.() ?? [];
        const leakedCoreMasters = rawMasters
            .filter(
                (m: any) =>
                    m &&
                    typeof m === 'object' &&
                    ('kerning' in m || 'kerning_rtl' in m)
            )
            .map((m: any) => String(m.id ?? ''));
        const shardKeysByStation: Record<string, string[]> = {};
        for (const id of ids) {
            shardKeysByStation[id] = [];
        }
        if (layout && typeof layout.kerningBuckets === 'number') {
            const base =
                typeof layout.kerningBase === 'number' ? layout.kerningBase : 0;
            for (let i = 0; i < layout.kerningBuckets; i++) {
                const doc = engine.getDocumentInstance?.(`kerning:${base + i}`);
                const map = doc?.getMap?.('kerning');
                if (!map) continue;
                map.forEach((_val: unknown, key: string) => {
                    const pipe = key.indexOf('|');
                    if (pipe <= 0) return;
                    const stationId = key.slice(0, pipe);
                    if (stationId in shardKeysByStation) {
                        shardKeysByStation[stationId].push(key);
                    }
                });
            }
        }
        for (const id of ids) {
            shardKeysByStation[id].sort();
        }
        return {
            hasLayout2: Boolean(layout),
            leakedCoreMasters,
            shardKeysByStation
        };
    }, targetIds);
}

test.describe.configure({ mode: 'serial' });

test.describe('cloud collaboration fuzz', () => {
    // The seed stays out of the title: with FUZZ_SEED=random the runner and
    // its worker each draw one, and the title must match. It is logged.
    test('five windows converge under seeded random edits', async ({
        browser,
        request
    }) => {
        test.setTimeout(Math.max(3_600_000, (STEPS * 10 + 1200) * 1000));
        console.log(
            `[fuzz] seed ${SEED}, ${STEPS} steps${STOP_AT ? `, stop at ${STOP_AT}` : ''}`
        );

        await assertServiceReachable(
            request,
            `${LOCAL_EDITOR_ORIGIN}/?test=true`,
            'Editor'
        );
        await assertServiceReachable(
            request,
            `${LOCAL_WEBSITE_ORIGIN}/`,
            'Website'
        );
        await assertServiceReachable(
            request,
            `${LOCAL_ROOM_ORIGIN}/`,
            'Collab room'
        );

        const random = makeSeededRandom(SEED);
        const pick = <T>(items: readonly T[]): T =>
            items[Math.floor(random() * items.length)];
        const delta = (size: number) =>
            (Math.floor(random() * size) + 1) * (random() < 0.5 ? -1 : 1);

        const runId = `${Date.now().toString(36)}-${process.pid}-fuzz-${test.info().workerIndex}`;
        const emails = makeCloudCollabEmails(runId);
        const ownerSession = await bootstrapCloudCollabSession(
            request,
            emails.owner,
            'owner'
        );
        const inviteeSession = await bootstrapCloudCollabSession(
            request,
            emails.invitee,
            'invitee'
        );
        const contexts: BrowserContext[] = [];
        // Room traffic of every browser, recorded before any page opens.
        const roomTraffic: CloudRoomTraffic[] = [];
        const newContext = async (session: typeof ownerSession) => {
            const context = await browser.newContext();
            // The fixture is far smaller than FUZZ_ROOM_LAYOUT's rooms; keep
            // them when the owner opens the font instead of shrinking.
            // Every window records how collaboration changed it
            // (js/collab-trace.ts); a failure attaches each window's trace.
            await context.addInitScript(() => {
                (window as any).__collabTrace = { enabled: true, entries: [] };
                // Which glyphs each window was told changed, for stale tiles.
                const changed: Array<{ at: number; glyphs: string[] }> = [];
                (window as any).__glyphChangedLog = changed;
                window.addEventListener('glyphChanged', (event) => {
                    const detail = (event as CustomEvent).detail ?? {};
                    changed.push({
                        at: Math.round(performance.now()),
                        glyphs: Array.isArray(detail.glyphNames)
                            ? detail.glyphNames
                            : [detail.glyphName].filter(Boolean)
                    });
                    if (changed.length > 500) {
                        changed.shift();
                    }
                });
            });
            await context.addInitScript(() => {
                let engine: any;
                Object.defineProperty(window, 'patchSyncEngine', {
                    configurable: true,
                    get: () => engine,
                    set: (value) => {
                        engine = value;
                        if (value?.roomLayoutFill) {
                            value.roomLayoutFill = () => null;
                        }
                    }
                });
            });
            roomTraffic.push(recordCloudRoomTraffic(context));
            await installCrossWindowTrackersOnContext(context);
            await attachCloudCollabCookies(context, session);
            contexts.push(context);
            return context;
        };
        const consoleTails = new Map<Page, string[]>();
        /** When a room last closed a socket for an expired token. */
        let lastTokenExpiryAt = Number.NEGATIVE_INFINITY;
        /** Window names for the failure report. */
        const trafficNames = new Map<Page, string>();
        const captureConsole = (page: Page) => {
            const lines: string[] = [];
            consoleTails.set(page, lines);
            page.on('console', (message) => {
                if (
                    message.type() !== 'warning' &&
                    message.type() !== 'error'
                ) {
                    return;
                }
                if (message.text().includes('Room token expired')) {
                    lastTokenExpiryAt = Date.now();
                }
                lines.push(
                    `${message.type()}: ${message.text().slice(0, 400)}`
                );
                if (lines.length > 40) {
                    lines.shift();
                }
            });
        };
        const log: string[] = [];
        const record = (line: string) => {
            log.push(line);
            console.log(`[fuzz] ${line}`);
        };
        let failed = false;
        let preCloseO2Trace: Awaited<
            ReturnType<typeof readCollabTrace>
        > | null = null;

        try {
            // ── Setup: owner saves the fixture font, invitee joins ───────
            const ownerContext = await newContext(ownerSession);
            const ownerSecondContext = await newContext(ownerSession);
            const inviteeContext = await newContext(inviteeSession);

            const mainPage = await ownerContext.newPage();
            captureConsole(mainPage);
            const mainErrors = await collectPageErrors(mainPage);
            record('setup: open M');
            await gotoEditorPage(mainPage, `${LOCAL_EDITOR_ORIGIN}/?test=true`);
            await waitForCanvasReady(mainPage);
            await waitForBridgeReady(mainPage);
            const familyName = `Fuzz-${runId}`;
            record('setup: load fixture font');
            await loadFuzzFont(mainPage, familyName);
            await waitForEditingCompile(mainPage);
            record('setup: save to cloud');
            // Save with several catalog and kerning rooms, so edits cross
            // rooms as they do in large fonts.
            await mainPage.evaluate((layout) => {
                const engine = (window as any).patchSyncEngine;
                const adopt = engine.adoptRoomLayout.bind(engine);
                engine.adoptRoomLayout = (chosen: any, options: any) =>
                    adopt({ ...chosen, ...layout }, options);
            }, FUZZ_ROOM_LAYOUT);
            const assetId = await saveCurrentFontToCloud(mainPage, familyName);
            expect(
                await mainPage.evaluate(
                    () => (window as any).patchSyncEngine.roomLayout
                )
            ).toMatchObject(FUZZ_ROOM_LAYOUT);
            await waitForOpenSessionReady(mainPage, assetId);
            await waitForBridgeReady(mainPage);
            await installEditingFontCompileTracker(mainPage);
            await waitForEditingCompile(mainPage);
            await waitForCloudLiveIdle(mainPage);

            const openEditor = async (page: Page) => {
                await focusView(page, 'ControlOrMeta+Shift+E', 'view-editor');
                await alignEditorCanvas(page, 'a', {
                    wght: FUZZ_STATIONS[0].wght
                });
                // The editing font holds the glyphs of the window’s text:
                // every window shows all fuzz glyphs.
                await openFuzzGlyph(page, 'a', FUZZ_STATIONS[0].id);
                await waitForEditingCompile(page);
            };
            const openLinked = async (main: Page) => {
                const linked = await openLinkedEditorWindow(main);
                captureConsole(linked);
                const errors = await collectPageErrors(linked);
                await waitForCanvasReady(linked);
                await waitForFontLoaded(linked);
                await waitForFullStateSync(linked);
                await waitForBridgeReady(linked);
                await waitForWindowSyncReady(linked);
                await installEditingFontCompileTracker(linked);
                await waitForWindowSyncPeers(main, linked);
                await openEditor(linked);
                return { linked, errors };
            };
            const openCloudWindow = async (
                context: BrowserContext,
                href: string
            ) => {
                const page = await context.newPage();
                captureConsole(page);
                const errors = await collectPageErrors(page);
                await gotoEditorPage(page, editorHrefWithTestMode(href));
                await waitForCanvasReady(page);
                await waitForFontLoaded(page);
                await waitForOpenSessionReady(page, assetId);
                await waitForBridgeReady(page);
                try {
                    await page.waitForFunction(
                        () =>
                            (window as any).cloudPlugin?.connectionStatus ===
                            'connected',
                        undefined,
                        { timeout: 60000 }
                    );
                } catch (err) {
                    const diag = await page
                        .evaluate(() => {
                            const cp = (window as any).cloudPlugin;
                            const ls = cp?._liveSession;
                            return {
                                connectionStatus: cp?.connectionStatus ?? null,
                                liveStatus: ls?.status ?? null,
                                reportedConnected:
                                    ls?._reportedConnected ?? null,
                                coreStatus: ls?.coreAdapter?.status ?? null,
                                pendingSyncCount: ls?.pendingSyncCount ?? null,
                                walHealth: ls?.walHealth ?? null,
                                walRecords:
                                    ls?._wal?.recordsFor?.()?.map((r: any) => ({
                                        documentId: r.documentId,
                                        seq: r.seq,
                                        state: r.state
                                    })) ?? [],
                                liveDocs: ls?.liveDocumentIds?.() ?? [],
                                transportStates: ls?._transportStates
                                    ? [
                                          ...(
                                              ls._transportStates as Map<
                                                  string,
                                                  any
                                              >
                                          ).entries()
                                      ].map(([id, st]) => ({
                                          id,
                                          kind: st.kind,
                                          outboxLen:
                                              st.outbox?.packets?.length ??
                                              st.packets?.length ??
                                              0,
                                          outboxPhase:
                                              st.outbox?.phase?.kind ??
                                              st.phase?.kind ??
                                              null
                                      }))
                                    : []
                            };
                        })
                        .catch((e) => ({ evalError: String(e) }));
                    const trace = await readCollabTrace(page).catch(() => null);
                    console.log(
                        `[fuzz] openCloudWindow connected timeout diagnostics: ${JSON.stringify(diag)}`
                    );
                    if (trace?.length) {
                        console.log(
                            `[fuzz] openCloudWindow timeout trace (last 30 of ${trace.length}):\n${trace
                                .slice(-30)
                                .map(
                                    (e: any) =>
                                        `  #${e.sequence} ${e.at}ms ${e.kind} [${(e.glyphs ?? []).join(' ')}] ${JSON.stringify(e.detail)}`
                                )
                                .join('\n')}`
                        );
                    }
                    const pageConsole = consoles.get(page);
                    if (pageConsole?.length) {
                        console.log(
                            `[fuzz] openCloudWindow timeout console:\n${pageConsole.map((l) => `  ${l}`).join('\n')}`
                        );
                    }
                    throw err;
                }
                await installEditingFontCompileTracker(page);
                await waitForEditingCompile(page);
                return { page, errors };
            };

            record('setup: M editor');
            await openEditor(mainPage);
            record('setup: open L1');
            const { linked: linkedPage, errors: linkedErrors } =
                await openLinked(mainPage);
            await waitForCloudLiveIdle(mainPage);

            record('setup: invite');
            const inviteResult = await mainPage.evaluate(
                (email) =>
                    (window as any).cloudPlugin.inviteUser(email, 'editor'),
                emails.invitee
            );
            expect(inviteResult?.inviteUrl).toContain('/invite?token=');
            const inviteeWebsite = await inviteeContext.newPage();
            const editorHref = await acceptCloudInviteAndGetEditorHref(
                inviteeWebsite,
                inviteResult.inviteUrl
            );
            expect(decodeURIComponent(editorHref)).toContain(assetId);
            await inviteeWebsite.close();

            record('setup: open I and O2');
            const [
                {
                    page: inviteePage,
                    errors: inviteeErrors,
                    linked: inviteeLinkedPage,
                    linkedErrors: inviteeLinkedErrors
                },
                { page: ownerSecondPage, errors: ownerSecondErrors }
            ] = await Promise.all([
                (async () => {
                    const { page, errors } = await openCloudWindow(
                        inviteeContext,
                        editorHref
                    );
                    await openEditor(page);
                    const { linked, errors: linkedErrors } =
                        await openLinked(page);
                    return { page, errors, linked, linkedErrors };
                })(),
                (async () => {
                    const { page, errors } = await openCloudWindow(
                        ownerSecondContext,
                        editorHref
                    );
                    await openEditor(page);
                    return { page, errors };
                })()
            ]);

            const windows: FuzzWindow[] = [
                {
                    name: 'M',
                    page: mainPage,
                    group: 'owner',
                    errors: mainErrors
                },
                {
                    name: 'L1',
                    page: linkedPage,
                    group: 'owner',
                    errors: linkedErrors
                },
                {
                    name: 'O2',
                    page: ownerSecondPage,
                    group: 'owner-second-browser',
                    errors: ownerSecondErrors
                },
                {
                    name: 'I',
                    page: inviteePage,
                    group: 'invitee',
                    errors: inviteeErrors
                },
                {
                    name: 'L2',
                    page: inviteeLinkedPage,
                    group: 'invitee',
                    errors: inviteeLinkedErrors
                }
            ];
            for (const fuzzWindow of windows) {
                trafficNames.set(fuzzWindow.page, fuzzWindow.name);
            }

            // ── Checks every step runs in every window ───────────────────
            type StepProfile = {
                step: number;
                paintMs: number;
                openMs: number;
                beginTrafficMs: number;
                beginIdleMs: number;
                beginSettleMs: number;
                baselineHit: boolean;
                applyMs: number;
                checkAllMs: number;
                convergeMs: number;
                convergePolls: number;
                compositesMaxMs: number;
                waitCompileMaxMs: number;
                outlinesMaxMs: number;
                outlinesPolls: number;
                binaryMs: number;
                peerBinaryFallbacks: number;
                tilesMaxMs: number;
                tilesPolls: number;
                expectTrafficMs: number;
                expectTrafficSleepMs: number;
                expectTrafficFetchMs: number;
                confirmMs: number;
                totalMs: number;
            };
            const stepProfiles: StepProfile[] = [];
            let activeProfile: StepProfile | null = null;
            const printProfileSummary = () => {
                if (!PROFILE || !stepProfiles.length) {
                    return;
                }
                const n = stepProfiles.length;
                const avg = (fn: (p: StepProfile) => number) =>
                    Math.round(
                        stepProfiles.reduce((sum, p) => sum + fn(p), 0) / n
                    );
                const hits = stepProfiles.filter((p) => p.baselineHit).length;
                const totalOutlinePolls = stepProfiles.reduce(
                    (s, p) => s + p.outlinesPolls,
                    0
                );
                const totalTilePolls = stepProfiles.reduce(
                    (s, p) => s + p.tilesPolls,
                    0
                );
                const totalPeerFallbacks = stepProfiles.reduce(
                    (s, p) => s + p.peerBinaryFallbacks,
                    0
                );
                console.log(
                    `[fuzz-profile] SUMMARY (${n} steps): avgTotal=${avg((p) => p.totalMs)}ms | ` +
                        `paint=${avg((p) => p.paintMs)}ms open=${avg((p) => p.openMs)}ms ` +
                        `beginTraffic=${avg((p) => p.beginTrafficMs)}ms (idle=${avg((p) => p.beginIdleMs)}ms settle=${avg((p) => p.beginSettleMs)}ms baselineHits=${hits}/${n}) ` +
                        `apply=${avg((p) => p.applyMs)}ms ` +
                        `checkAll=${avg((p) => p.checkAllMs)}ms [converge=${avg((p) => p.convergeMs)}ms(${(stepProfiles.reduce((s, p) => s + p.convergePolls, 0) / n).toFixed(1)}p) ` +
                        `comp=${avg((p) => p.compositesMaxMs)}ms waitC=${avg((p) => p.waitCompileMaxMs)}ms ` +
                        `outlines=${avg((p) => p.outlinesMaxMs)}ms(polls=${totalOutlinePolls}) ` +
                        `binary=${avg((p) => p.binaryMs)}ms(peerFallbacks=${totalPeerFallbacks}) ` +
                        `tiles=${avg((p) => p.tilesMaxMs)}ms(polls=${totalTilePolls})] ` +
                        `expectTraffic=${avg((p) => p.expectTrafficMs)}ms (sleep=${avg((p) => p.expectTrafficSleepMs)}ms fetch=${avg((p) => p.expectTrafficFetchMs)}ms) ` +
                        `confirm=${avg((p) => p.confirmMs)}ms`
                );
            };
            let lastConvergedAt = 0;
            let lastConvergedTrafficSig: string | null = null;
            let lastConvergedMainHash: string | undefined;
            let lastConvergedMainSnapshot: FuzzSnapshot | null = null;
            let lastConvergedMainRoomMeta: {
                glyphNameEntries: Array<[string, string]>;
                layoutIds: string[];
                roomUrl: string;
                assetId: string;
            } | null = null;
            const readPendingCascadePreviews = async (
                page: Page
            ): Promise<string[]> =>
                page
                    .evaluate(() =>
                        (
                            (window as any).remoteCascadePreview
                                ?.pendingTargets ?? []
                        ).map(
                            (target: { glyphName: string; layerId: string }) =>
                                `${target.glyphName}/${target.layerId}`
                        )
                    )
                    .catch(() => []);
            const converge = async (
                label: string,
                timeout = 90000,
                convergeOptions?: {
                    expectChange?: boolean;
                    expectedHash?: string | null;
                }
            ) => {
                const convergeStarted = performance.now();
                const reference = windows[0];
                const deadline = Date.now() + timeout;
                let attempt = 0;
                let lastMainHash: string | undefined = lastConvergedMainHash;
                let lastMainSnapshot: FuzzSnapshot | null =
                    lastConvergedMainSnapshot;
                let states: Array<
                    Awaited<ReturnType<typeof readFuzzConvergeState>>
                > = [];
                let targetHashForLagging: string | null = null;
                let laggingIndices: number[] | null = null;
                let needFinalFullVerify = false;
                for (;;) {
                    const isPartialPoll =
                        attempt > 0 &&
                        !needFinalFullVerify &&
                        states.length === windows.length &&
                        laggingIndices !== null &&
                        laggingIndices.length > 0 &&
                        laggingIndices.length < windows.length;
                    const awaitTimeoutMs = Math.min(
                        1000,
                        Math.max(25, deadline - Date.now())
                    );
                    const readWindowState = (
                        index: number,
                        awaitChange?: {
                            fromHash?: string;
                            expectedHash?: string;
                            timeoutMs: number;
                        }
                    ) => {
                        const window = windows[index];
                        return withinTime(
                            window === reference
                                ? readFuzzConvergeState(window.page, {
                                      includeRoomMeta: true,
                                      skipSnapshotWhenPending: true,
                                      ...(lastMainHash
                                          ? {
                                                skipSnapshotIfHash: lastMainHash
                                            }
                                          : {}),
                                      ...(awaitChange
                                          ? { awaitHashChange: awaitChange }
                                          : {})
                                  })
                                : readFuzzConvergeState(window.page, {
                                      digestOnly: true,
                                      ...(awaitChange
                                          ? { awaitHashChange: awaitChange }
                                          : {})
                                  }),
                            60000,
                            `${window.name}: reading its font`
                        );
                    };
                    let usedEventWait = false;
                    if (isPartialPoll && laggingIndices) {
                        usedEventWait = true;
                        const awaitOpt = targetHashForLagging
                            ? {
                                  expectedHash: targetHashForLagging,
                                  timeoutMs: awaitTimeoutMs
                              }
                            : lastMainHash
                              ? {
                                    fromHash: lastMainHash,
                                    timeoutMs: awaitTimeoutMs
                                }
                              : undefined;
                        const updated = await Promise.all(
                            laggingIndices.map((idx) =>
                                readWindowState(idx, awaitOpt)
                            )
                        );
                        for (let i = 0; i < laggingIndices.length; i += 1) {
                            states[laggingIndices[i]] = updated[i];
                        }
                        needFinalFullVerify = true;
                    } else {
                        const initialExpectedHash =
                            attempt === 0 && convergeOptions?.expectedHash
                                ? convergeOptions.expectedHash
                                : null;
                        const awaitOpt =
                            !needFinalFullVerify &&
                            (attempt > 0 ||
                                (attempt === 0 &&
                                    (Boolean(initialExpectedHash) ||
                                        (convergeOptions?.expectChange ===
                                            true &&
                                            Boolean(lastMainHash)))))
                                ? (targetHashForLagging ?? initialExpectedHash)
                                    ? {
                                          expectedHash: (targetHashForLagging ??
                                              initialExpectedHash)!,
                                          timeoutMs: awaitTimeoutMs
                                      }
                                    : lastMainHash
                                      ? {
                                            fromHash: lastMainHash,
                                            timeoutMs: awaitTimeoutMs
                                        }
                                      : undefined
                                : undefined;
                        usedEventWait = Boolean(awaitOpt);
                        states = await Promise.all(
                            windows.map((_, index) =>
                                readWindowState(index, awaitOpt)
                            )
                        );
                        needFinalFullVerify = false;
                    }
                    // A document that refused an update stays refused until
                    // reload, so a broken one fails the run at once (before
                    // serializing any fallback snapshot).
                    for (let index = 0; index < windows.length; index++) {
                        const window = windows[index];
                        const { broken } = states[index];
                        if (broken.length) {
                            throw new Error(
                                `${label}: ${window.name} has broken documents\n${broken.join('\n')}\n${(consoleTails.get(window.page) ?? []).join('\n')}`
                            );
                        }
                    }
                    const referenceHash = states[0].snapshotHash;
                    if (states[0].snapshot && referenceHash !== null) {
                        lastMainHash = referenceHash;
                        lastMainSnapshot = states[0].snapshot;
                    }
                    let snapshot: FuzzSnapshot | null =
                        states[0].snapshot ??
                        (referenceHash !== null &&
                        referenceHash === lastMainHash
                            ? lastMainSnapshot
                            : null);
                    const differences: string[] = [];
                    const mismatchedPeerIndices: number[] = [];
                    if (referenceHash !== null) {
                        for (let index = 1; index < windows.length; index++) {
                            if (states[index].snapshotHash !== referenceHash) {
                                mismatchedPeerIndices.push(index);
                                differences.push(
                                    `${windows[index].name} state-hash: ${states[index].snapshotHash} vs ${reference.name} ${referenceHash}`
                                );
                            }
                        }
                    }
                    // A collaborator cascade this window still shows as a
                    // preview: its model may agree while its documents lag.
                    for (let index = 0; index < windows.length; index++) {
                        const window = windows[index];
                        for (const target of states[index].pendingTargets) {
                            differences.push(
                                `${window.name} preview:${target}: still a preview, not stored`
                            );
                        }
                    }
                    // If all 5 windows already match and no preview targets
                    // remain, flush debounced stored-composite repair checks
                    // once catch-ups are idle instead of waiting 10s for the
                    // production debounce timer. Any repair written is
                    // converged on the next loop iteration.
                    const windowsWithPendingChecks = windows.filter(
                        (_, index) => states[index].pendingChecks.length > 0
                    );
                    if (
                        !differences.length &&
                        windowsWithPendingChecks.length > 0 &&
                        !states.some((state) => state.hasCatchUpInFlight)
                    ) {
                        const flushResults = await Promise.all(
                            windowsWithPendingChecks.map((w) =>
                                w.page.evaluate(() => {
                                    const preview = (window as any)
                                        .remoteCascadePreview;
                                    const repaired =
                                        preview?.flushPendingChecks?.();
                                    return {
                                        repaired:
                                            typeof repaired === 'number'
                                                ? repaired
                                                : -1,
                                        pendingChecks:
                                            preview?.pendingChecks?.length ?? 0,
                                        pendingTargets:
                                            preview?.pendingTargets?.length ?? 0
                                    };
                                })
                            )
                        );
                        const allCleanNoOp = flushResults.every(
                            (r) =>
                                r.repaired === 0 &&
                                r.pendingChecks === 0 &&
                                r.pendingTargets === 0
                        );
                        if (!allCleanNoOp) {
                            attempt++;
                            continue;
                        }
                        for (let index = 0; index < windows.length; index++) {
                            states[index].pendingChecks = [];
                        }
                    }
                    for (let index = 0; index < windows.length; index++) {
                        const window = windows[index];
                        // Composites this window checks against their
                        // components once the stored changes are quiet.
                        for (const glyphName of states[index].pendingChecks) {
                            differences.push(
                                `${window.name} check:${glyphName}: composites not checked yet`
                            );
                        }
                    }
                    if (!differences.length) {
                        if (needFinalFullVerify) {
                            // Confirm all 5 windows simultaneously after a
                            // lagging-only re-poll so no skipped window could
                            // have mutated or broken in the meantime.
                            laggingIndices = null;
                            targetHashForLagging = null;
                            attempt++;
                            continue;
                        }
                        const resolvedSnapshot =
                            snapshot ??
                            (
                                await withinTime(
                                    readFuzzConvergeState(reference.page, {
                                        includeRoomMeta: true
                                    }),
                                    60000,
                                    `${reference.name}: reading its font`
                                )
                            ).snapshot;
                        lastConvergedAt = Date.now();
                        lastConvergedTrafficSig =
                            roomTrafficQuietSignature(roomTraffic);
                        lastConvergedMainHash = referenceHash ?? undefined;
                        lastConvergedMainSnapshot = resolvedSnapshot;
                        lastConvergedMainRoomMeta = states[0].roomMeta ?? null;
                        if (activeProfile) {
                            activeProfile.convergeMs = Math.round(
                                performance.now() - convergeStarted
                            );
                            activeProfile.convergePolls = attempt + 1;
                        }
                        return resolvedSnapshot;
                    }
                    if (Date.now() > deadline) {
                        // Expand digest-only peer mismatches into full per-key
                        // diffs so timeout diagnostics stay 100% detailed.
                        if (mismatchedPeerIndices.length) {
                            const resolvedSnapshot =
                                snapshot ??
                                (
                                    await withinTime(
                                        readFuzzConvergeState(reference.page, {
                                            includeRoomMeta: true
                                        }),
                                        60000,
                                        `${reference.name}: reading full snapshot for timeout diagnostics`
                                    )
                                ).snapshot;
                            const expected = flatten(resolvedSnapshot);
                            const fullPeers = await Promise.all(
                                mismatchedPeerIndices.map((index) =>
                                    withinTime(
                                        readFuzzConvergeState(
                                            windows[index].page
                                        ),
                                        60000,
                                        `${windows[index].name}: reading full snapshot for timeout diagnostics`
                                    )
                                )
                            );
                            const detailedDifferences = differences.filter(
                                (line) => !line.includes(' state-hash: ')
                            );
                            for (
                                let i = 0;
                                i < mismatchedPeerIndices.length;
                                i++
                            ) {
                                const peerWindow =
                                    windows[mismatchedPeerIndices[i]];
                                const actual = flatten(fullPeers[i].snapshot);
                                for (const key of changedKeys(
                                    expected,
                                    actual
                                )) {
                                    detailedDifferences.push(
                                        `${peerWindow.name} ${key}: ${actual[key]} vs ${reference.name} ${expected[key]}`
                                    );
                                }
                            }
                            differences.length = 0;
                            differences.push(...detailedDifferences);
                        }
                        const logs: string[] = [];
                        const differing = [
                            ...new Set(
                                differences.map(
                                    (line) =>
                                        line
                                            .split(' ')[1]
                                            .replace(
                                                /^(glyph|props|cp|preview):/,
                                                ''
                                            )
                                            .replace(/:$/, '')
                                            .split('/')[0]
                                )
                            )
                        ];
                        // A window whose model differs from documents that
                        // match everyone else’s drifted; one whose documents
                        // differ is still waiting for an update.
                        const differingDrawings = [
                            ...new Set(
                                differences
                                    .map((line) =>
                                        line
                                            .split(' ')[1]
                                            .replace(/^preview:/, '')
                                            .replace(/:$/, '')
                                    )
                                    .filter((key) => key.includes('/'))
                            )
                        ].map((key) => key.split('/') as [string, string]);
                        for (const window of windows) {
                            const sync = await window.page.evaluate((names) => {
                                const w = window as any;
                                const bridge = w.patchSyncEngine;
                                const plugin = w.cloudPlugin;
                                const toHex = (bytes: Uint8Array | null) =>
                                    bytes
                                        ? Array.from(bytes)
                                              .map((b) =>
                                                  b
                                                      .toString(16)
                                                      .padStart(2, '0')
                                              )
                                              .join('')
                                        : null;
                                return {
                                    pending:
                                        plugin?._liveSession
                                            ?.pendingSyncCount ?? null,
                                    status: plugin?.connectionStatus,
                                    docs: names.map((name: string) => {
                                        const id =
                                            bridge?.glyphDocumentIdForName?.(
                                                name
                                            ) ?? null;
                                        // Every catalog entry under this
                                        // name, deleted ones too, and
                                        // whether glyphOrder lists it.
                                        const fontJson = bridge?._fontJson;
                                        const catalog =
                                            fontJson?.glyphCatalog ??
                                            fontJson?.format_specific?.[
                                                'com.counterpunch.cloud'
                                            ]?.glyphCatalog ??
                                            {};
                                        const entries = Object.values(
                                            catalog as Record<string, any>
                                        )
                                            .filter(
                                                (entry: any) =>
                                                    entry?.name === name
                                            )
                                            .map(
                                                (entry: any) =>
                                                    `${entry.glyphId}${entry.deleted ? ' deleted' : ''} gen ${entry.generation ?? 0}`
                                            );
                                        const order =
                                            bridge?.fontMap
                                                ?.get?.('glyphOrder')
                                                ?.toArray?.() ?? [];
                                        const liveId = Object.values(
                                            catalog as Record<string, any>
                                        ).find(
                                            (entry: any) =>
                                                entry?.name === name &&
                                                !entry.deleted
                                        )?.glyphId;
                                        const liveResident = liveId
                                            ? bridge?.hasResidentGlyphDocument?.(
                                                  `glyph:${liveId}`
                                              )
                                            : null;
                                        return `${name} ${id} sv=${id ? toHex(bridge.encodeDocumentStateVector?.(id) ?? null) : '-'} catalog [${entries.join(', ')}] ${order.includes(name) ? 'in' : 'not in'} glyphOrder; live id ${liveResident ? 'resident' : 'not resident'}`;
                                    }),
                                    // Which glyph documents this window
                                    // holds of those the catalog lists.
                                    residency: `${bridge?.hasSparseWorkingSet?.() ? 'sparse' : 'full'}, ${bridge?.listLiveGlyphDocumentIds?.()?.length ?? '?'} glyph documents resident, ${bridge?.listLiveCatalogGlyphIds?.()?.length ?? '?'} live in the catalog`
                                };
                            }, differing);
                            logs.push(
                                `${window.name} sync: pending ${sync.pending}, ${sync.status}, ${sync.residency}; ${sync.docs.join('; ')}`
                            );
                        }
                        for (const window of windows) {
                            logs.push(
                                `${window.name} model vs its documents:\n  ${(await readModelVsDocuments(window.page, differingDrawings)).join('\n  ')}`,
                                `${window.name} change log:\n  ${(await readChangeLogTail(window.page, 12)).join('\n  ')}`,
                                `${window.name} console:\n  ${(consoleTails.get(window.page) ?? []).join('\n  ')}`
                            );
                        }
                        throw new Error(
                            `${label}: windows did not converge\n${differences.join('\n')}\n${logs.join('\n')}`
                        );
                    }
                    // Track which windows are still lagging so the next poll
                    // re-evaluates only them (with event-driven awaitHashChange)
                    // instead of re-polling already-converged windows. Never
                    // loop back-to-back in partial-poll mode: if a partial poll
                    // still sees differences (e.g. `states[0]` moved to a merged
                    // hash during concurrent edits), force a full 5-window poll
                    // on the next iteration.
                    if (isPartialPoll) {
                        laggingIndices = null;
                        targetHashForLagging = null;
                    } else {
                        const movedHash =
                            referenceHash !== null &&
                            referenceHash !== lastMainHash
                                ? referenceHash
                                : (states.find(
                                      (s) =>
                                          s.snapshotHash !== null &&
                                          s.snapshotHash !== lastMainHash
                                  )?.snapshotHash ?? referenceHash);
                        targetHashForLagging = movedHash ?? null;
                        if (targetHashForLagging !== null) {
                            const nextLagging: number[] = [];
                            for (
                                let index = 0;
                                index < windows.length;
                                index++
                            ) {
                                const st = states[index];
                                if (
                                    st.broken.length > 0 ||
                                    st.snapshotHash !== targetHashForLagging ||
                                    st.pendingTargets.length > 0 ||
                                    st.pendingChecks.length > 0 ||
                                    st.hasCatchUpInFlight
                                ) {
                                    nextLagging.push(index);
                                }
                            }
                            laggingIndices =
                                nextLagging.length > 0 &&
                                nextLagging.length < windows.length
                                    ? nextLagging
                                    : null;
                        } else {
                            laggingIndices = null;
                        }
                    }
                    attempt++;
                    if (!usedEventWait) {
                        const pollDelay = [25, 50, 75, 100, 150][
                            Math.min(attempt - 1, 4)
                        ];
                        await new Promise<void>((resolve) =>
                            setTimeout(resolve, pollDelay)
                        );
                    }
                }
            };
            // The compiled font against the model, in every window: names
            // the compiler gives glyphs, from the baseline, and M's facts
            // after the last check, for the per-edit change check.
            let binaryDefaults: Record<string, string> | null = null;
            let binaryDigest: BinaryDigest | null = null;
            const checkAll = async (
                label: string,
                options?: {
                    convergeTimeout?: number;
                    convergedSnapshot?: FuzzSnapshot;
                    expectChange?: boolean;
                    expectedHash?: string | null;
                }
            ) => {
                const snapshot =
                    options?.convergedSnapshot ??
                    (await converge(label, options?.convergeTimeout, {
                        expectChange: options?.expectChange,
                        expectedHash: options?.expectedHash
                    }));
                for (const window of windows) {
                    if (window.errors.length) {
                        // Is a layer without a width still in the shared
                        // document, or was it only an in-between state?
                        const missing: string[] = [];
                        for (const name of FUZZ_GLYPHS) {
                            for (const { id } of FUZZ_STATIONS) {
                                const keys = await extractYDocDrawingKeys(
                                    window.page,
                                    name,
                                    id
                                );
                                if (!keys.includes('width')) {
                                    missing.push(
                                        `${name}/${id}: ${keys.join(',')}`
                                    );
                                }
                            }
                        }
                        record(
                            `${window.name} page errors; drawings without width now: ${missing.join('; ') || 'none'}; console:\n  ${(consoleTails.get(window.page) ?? []).slice(-15).join('\n  ')}`
                        );
                    }
                    expect(
                        window.errors,
                        `${label}: page errors in ${window.name}`
                    ).toEqual([]);
                }
                expect(
                    metricsKeyMismatches(snapshot),
                    `${label}: metrics keys`
                ).toEqual([]);
                expect(
                    snapshot.deps,
                    `${label}: font-deps edges match model`
                ).toEqual(expectedFontDepsFromSnapshot(snapshot));
                const checkBinaryForWindow = async (
                    window: FuzzWindow,
                    precollected?: Awaited<
                        ReturnType<typeof collectBinaryFacts>
                    >
                ) => {
                    const raw =
                        precollected ??
                        (await withinTime(
                            collectBinaryFacts(window.page, {
                                reuseFreshCompile: true
                            }),
                            60000,
                            `${window.name}: reading its compiled font`
                        ));
                    binaryDefaults ??= defaultBinaryNames(raw);
                    let binary = compareBinaryWithModel(raw, binaryDefaults);
                    if (
                        !raw.model.documents &&
                        binary.problems.some((problem) =>
                            problem.startsWith('kern ')
                        )
                    ) {
                        const documents = await window.page
                            .evaluate(() => {
                                const json = (
                                    window as any
                                ).patchSyncEngine?.getFontJsonSnapshot?.();
                                if (!json) return null;
                                const kerning: Record<
                                    string,
                                    Record<string, number>
                                > = {};
                                for (const master of json.masters ?? []) {
                                    kerning[String(master.id)] = {
                                        ...(master.kerning ?? {}),
                                        ...(master.kerning_rtl ?? {})
                                    };
                                }
                                return {
                                    kerning,
                                    firstGroups: json.first_kern_groups ?? {},
                                    secondGroups: json.second_kern_groups ?? {}
                                };
                            })
                            .catch(() => null);
                        if (documents) {
                            binary = compareBinaryWithModel(
                                {
                                    ...raw,
                                    model: { ...raw.model, documents }
                                },
                                binaryDefaults
                            );
                        }
                    }
                    if (binary.problems.length) {
                        // The font as this window's documents hold it, to
                        // compile again outside the browser.
                        const fontJson = await window.page
                            .evaluate(() =>
                                JSON.stringify(
                                    (
                                        window as any
                                    ).patchSyncEngine?.getFontJsonSnapshot?.() ??
                                        null
                                )
                            )
                            .catch(() => null);
                        if (fontJson) {
                            fs.writeFileSync(
                                test
                                    .info()
                                    .outputPath(
                                        `binary-font-${window.name}.json`
                                    ),
                                fontJson
                            );
                        }
                    }
                    expect(
                        binary.problems,
                        `${label}: compiled font in ${window.name} against its model`
                    ).toEqual([]);
                    if (window === windows[0]) {
                        binaryDigest = binary.digest;
                    }
                };
                const compositeCheckNames = FUZZ_COMPOSITES.concat([
                    'adieresis.ss01'
                ]);
                const results = await Promise.all(
                    windows.map(async (window, index) => {
                        // Fuse automatic-composite and compileReady checks into
                        // the outlines/binary IPC (saving 1 serial Playwright
                        // round-trip on all 5 windows per step), running tiles
                        // concurrently. If `!compileReady`, await
                        // `waitForEditingCompile` and re-read BOTH composites
                        // and compiledOutlines so neither is asserted against a
                        // pre-compile state.
                        let compMs = 0;
                        let waitCMs = 0;
                        let outMs = 0;
                        let outlinePolls = 0;
                        let binMs = 0;
                        let tilesMs = 0;
                        let tilePolls = 0;
                        const isReference = index === 0;
                        const readOutlinesAndBinary = async () => {
                            const tOut = performance.now();
                            let compiled: Awaited<
                                ReturnType<typeof readCompiledOutlines>
                            >;
                            let rawBinary:
                                | Awaited<ReturnType<typeof collectBinaryFacts>>
                                | undefined;
                            let recompiledDuringPoll = false;
                            let compositeMismatches: string[];
                            let compileReady: boolean;
                            let tileDigest:
                                | {
                                      staleNames: string[];
                                      outlinesHash: string | null;
                                  }
                                | undefined;
                            let stateMachineIssues: string[] | undefined;
                            const expectLinked =
                                window.name === 'L1' || window.name === 'L2';
                            if (isReference) {
                                // Fuse M's fresh compile, seedHash, outline
                                // shaping, binary fact collection, in-browser
                                // compileReady wait, composite check, initial
                                // overview tile digest, and 12-machine state
                                // check into one Playwright IPC round-trip.
                                rawBinary = await withinTime(
                                    collectBinaryFacts(window.page, {
                                        readOutlines: {
                                            text: FUZZ_TEXT,
                                            location: FUZZ_COMPARE_LOCATION
                                        },
                                        checkComposites: compositeCheckNames,
                                        awaitCompileReady: true,
                                        readTiles: {
                                            glyphNames: FUZZ_GLYPHS,
                                            fixedLocation:
                                                FUZZ_COMPARE_LOCATION,
                                            deferFixedOutlinesUntilClean: false,
                                            awaitCleanMs: 1200
                                        },
                                        checkStateMachines: { expectLinked }
                                    }),
                                    180000,
                                    `${window.name}: compiling its font fresh & collecting binary facts`
                                );
                                compiled = rawBinary.compiledOutlines ?? {
                                    editing: null,
                                    fresh: null,
                                    freshHash: null,
                                    seedHash: null,
                                    error: rawBinary.error ?? 'not compiled'
                                };
                                compositeMismatches =
                                    rawBinary.composites?.mismatches ?? [];
                                compileReady =
                                    rawBinary.composites?.compileReady ?? false;
                                tileDigest = rawBinary.tiles;
                                stateMachineIssues =
                                    rawBinary.stateMachineIssues;
                            } else {
                                compiled = await withinTime(
                                    readCompiledOutlines(window.page, {
                                        skipFreshCompile: true,
                                        checkComposites: true,
                                        awaitCompileReady: true,
                                        skipReadIfNotCompileReady: true,
                                        readTiles: {
                                            glyphNames: FUZZ_GLYPHS,
                                            fixedLocation:
                                                FUZZ_COMPARE_LOCATION,
                                            deferFixedOutlinesUntilClean: false,
                                            awaitCleanMs: 1200
                                        },
                                        checkStateMachines: { expectLinked }
                                    }),
                                    180000,
                                    `${window.name}: reading its editing font & seed hash`
                                );
                                compositeMismatches =
                                    compiled.composites?.mismatches ?? [];
                                compileReady =
                                    compiled.composites?.compileReady ?? false;
                                tileDigest = compiled.tiles;
                                stateMachineIssues =
                                    compiled.stateMachineIssues;
                            }
                            if (!compileReady) {
                                const tWaitC = performance.now();
                                await withinTime(
                                    waitForEditingCompile(window.page, {
                                        settleMs: 0
                                    }),
                                    180000,
                                    `${window.name}: its editing compile`
                                );
                                waitCMs = performance.now() - tWaitC;
                                // Re-read both composites and compiledOutlines
                                // after editing compile settles so neither is
                                // asserted against a pre-compile state.
                                if (isReference) {
                                    const refreshed = await withinTime(
                                        readCompiledOutlines(window.page, {
                                            skipFreshCompile: true,
                                            checkComposites: true,
                                            readTiles: {
                                                glyphNames: FUZZ_GLYPHS,
                                                fixedLocation:
                                                    FUZZ_COMPARE_LOCATION,
                                                deferFixedOutlinesUntilClean: false,
                                                awaitCleanMs: 1200
                                            },
                                            checkStateMachines: { expectLinked }
                                        }),
                                        180000,
                                        `${window.name}: re-reading composites & editing font after compile`
                                    );
                                    compositeMismatches =
                                        refreshed.composites?.mismatches ?? [];
                                    tileDigest = refreshed.tiles;
                                    stateMachineIssues =
                                        refreshed.stateMachineIssues;
                                    if (
                                        !compiled.error &&
                                        compiled.fresh &&
                                        compiled.seedHash &&
                                        refreshed.seedHash === compiled.seedHash
                                    ) {
                                        compiled = {
                                            ...compiled,
                                            editing: refreshed.editing,
                                            error: refreshed.error
                                        };
                                    } else {
                                        recompiledDuringPoll = true;
                                        compiled = await withinTime(
                                            readCompiledOutlines(window.page, {
                                                readTiles: {
                                                    glyphNames: FUZZ_GLYPHS,
                                                    fixedLocation:
                                                        FUZZ_COMPARE_LOCATION,
                                                    deferFixedOutlinesUntilClean: false,
                                                    awaitCleanMs: 1200
                                                },
                                                checkStateMachines: {
                                                    expectLinked
                                                }
                                            }),
                                            180000,
                                            `${window.name}: compiling its font fresh`
                                        );
                                        tileDigest = compiled.tiles;
                                        stateMachineIssues =
                                            compiled.stateMachineIssues;
                                    }
                                } else {
                                    compiled = await withinTime(
                                        readCompiledOutlines(window.page, {
                                            skipFreshCompile: true,
                                            checkComposites: true,
                                            readTiles: {
                                                glyphNames: FUZZ_GLYPHS,
                                                fixedLocation:
                                                    FUZZ_COMPARE_LOCATION,
                                                deferFixedOutlinesUntilClean: false,
                                                awaitCleanMs: 1200
                                            },
                                            checkStateMachines: { expectLinked }
                                        }),
                                        180000,
                                        `${window.name}: re-reading composites & editing font after compile`
                                    );
                                    compositeMismatches =
                                        compiled.composites?.mismatches ?? [];
                                    tileDigest = compiled.tiles;
                                    stateMachineIssues =
                                        compiled.stateMachineIssues;
                                }
                            }
                            if (compositeMismatches.length) {
                                // Stale in the model only, or in this window's
                                // documents too (a missed update)?
                                const drawings = [
                                    ...new Set(
                                        compositeMismatches.map(
                                            (line) => line.split(' ')[0]
                                        )
                                    )
                                ].map(
                                    (key) => key.split('/') as [string, string]
                                );
                                record(
                                    `${label}: ${window.name} composites:\n  ${(
                                        await readModelVsDocuments(
                                            window.page,
                                            drawings
                                        )
                                    ).join('\n  ')}`
                                );
                            }
                            expect(
                                compositeMismatches,
                                `${label}: automatic composites in ${window.name}`
                            ).toEqual([]);
                            const outlinesMatch = (result: typeof compiled) =>
                                !result.error &&
                                JSON.stringify(result.editing) ===
                                    JSON.stringify(result.fresh);
                            if (isReference && !outlinesMatch(compiled)) {
                                await expect
                                    .poll(
                                        async () => {
                                            outlinePolls++;
                                            // Keep seedHash (~1ms) so we reuse
                                            // `compiled.fresh` while M's model
                                            // stays unchanged, and wait in-page
                                            // on `editingFontCompiled` (FG-5) so
                                            // M's editing compile resolves on the
                                            // exact frame without CDP poll jitter.
                                            const expectedFreshJson =
                                                !compiled.error &&
                                                compiled.fresh
                                                    ? JSON.stringify(
                                                          compiled.fresh
                                                      )
                                                    : null;
                                            const polled = await withinTime(
                                                readCompiledOutlines(
                                                    window.page,
                                                    {
                                                        skipFreshCompile: true,
                                                        skipIfEditingFontUnchanged:
                                                            !expectedFreshJson &&
                                                            !compiled.error &&
                                                            compiled.editing !==
                                                                null,
                                                        ...(expectedFreshJson
                                                            ? {
                                                                  awaitEditingOutlinesMatch:
                                                                      {
                                                                          expectedJson:
                                                                              expectedFreshJson,
                                                                          timeoutMs: 2000
                                                                      }
                                                              }
                                                            : {})
                                                    }
                                                ),
                                                180000,
                                                `${window.name}: reading its editing font & seed hash`
                                            );
                                            if (polled.unchanged) {
                                                return false;
                                            }
                                            if (
                                                !compiled.error &&
                                                compiled.fresh &&
                                                compiled.seedHash &&
                                                polled.seedHash ===
                                                    compiled.seedHash
                                            ) {
                                                compiled = {
                                                    ...compiled,
                                                    editing: polled.editing,
                                                    error: polled.error
                                                };
                                            } else {
                                                recompiledDuringPoll = true;
                                                compiled = await withinTime(
                                                    readCompiledOutlines(
                                                        window.page
                                                    ),
                                                    180000,
                                                    `${window.name}: compiling its font fresh`
                                                );
                                            }
                                            return outlinesMatch(compiled);
                                        },
                                        {
                                            timeout: 60000,
                                            intervals: [25, 50, 100, 250, 500],
                                            message: `${label}: compiled outlines in ${window.name} are stale`
                                        }
                                    )
                                    .toBe(true)
                                    .catch(async (error) => {
                                        // A preview overlay compiles what no document
                                        // holds; name any still pending.
                                        const previews =
                                            await readPendingCascadePreviews(
                                                window.page
                                            );
                                        const why = `${await diagnoseStaleCompile(window.page)}; cascade previews: ${previews.join(', ') || 'none'}`;
                                        record(
                                            `${label}: ${window.name} stale compile: ${why}`
                                        );
                                        // The font this window compiles, to compile it
                                        // again outside the browser.
                                        const fontJson = await window.page
                                            .evaluate(() =>
                                                JSON.stringify(
                                                    (
                                                        window as any
                                                    ).patchSyncEngine?.getFontJsonSnapshot?.() ??
                                                        null
                                                )
                                            )
                                            .catch(() => null);
                                        if (fontJson) {
                                            fs.writeFileSync(
                                                test
                                                    .info()
                                                    .outputPath(
                                                        `font-${window.name}.json`
                                                    ),
                                                fontJson
                                            );
                                        }
                                        throw new Error(
                                            `${error instanceof Error ? error.message : String(error)}\n${why}\n${compiled.error ?? ''}\nediting ${JSON.stringify(compiled.editing)}\nfresh   ${JSON.stringify(compiled.fresh)}`
                                        );
                                    });
                            }
                            outMs = performance.now() - tOut;
                            if (isReference && recompiledDuringPoll) {
                                const tBin = performance.now();
                                rawBinary = await withinTime(
                                    collectBinaryFacts(window.page, {
                                        reuseFreshCompile: true
                                    }),
                                    60000,
                                    `${window.name}: reading its compiled font`
                                );
                                binMs = performance.now() - tBin;
                                tileDigest = undefined;
                            }
                            return {
                                compiled,
                                rawBinary,
                                tileDigest,
                                stateMachineIssues
                            };
                        };
                        const settleTiles = async (initialTileDigest?: {
                            staleNames: string[];
                            outlinesHash: string | null;
                        }) => {
                            const tTiles = performance.now();
                            let tileDigest =
                                initialTileDigest ??
                                (await withinTime(
                                    overviewTileDigest(
                                        window.page,
                                        FUZZ_GLYPHS,
                                        FUZZ_COMPARE_LOCATION
                                    ),
                                    60000,
                                    `${window.name}: reading its overview tiles`
                                ));
                            if (tileDigest.staleNames.length > 0) {
                                await expect
                                    .poll(
                                        async () => {
                                            tilePolls++;
                                            tileDigest =
                                                await overviewTileDigest(
                                                    window.page,
                                                    FUZZ_GLYPHS,
                                                    FUZZ_COMPARE_LOCATION,
                                                    {
                                                        deferFixedOutlinesUntilClean: true
                                                    }
                                                );
                                            return tileDigest.staleNames;
                                        },
                                        {
                                            timeout: 30000,
                                            intervals: [25, 50, 75, 100, 150],
                                            message: `${label}: stale overview tiles in ${window.name}`
                                        }
                                    )
                                    .toEqual([])
                                    .catch(async (error) => {
                                        throw new Error(
                                            `${error instanceof Error ? error.message : String(error)}\n${(
                                                await describeStaleTiles(
                                                    window.page,
                                                    tileDigest.staleNames
                                                )
                                            ).join('\n')}`
                                        );
                                    });
                                // Fetch the fixed-location outline digest once
                                // after stale tiles settle (skipped while stale),
                                // without re-running binaryDigestsAt(tileLocation).
                                if (tileDigest.outlinesHash === null) {
                                    tileDigest = await withinTime(
                                        overviewTileDigest(
                                            window.page,
                                            FUZZ_GLYPHS,
                                            FUZZ_COMPARE_LOCATION,
                                            { onlyFixedOutlines: true }
                                        ),
                                        60000,
                                        `${window.name}: reading settled overview tiles`
                                    );
                                }
                            }
                            tilesMs = performance.now() - tTiles;
                            return tileDigest;
                        };
                        const {
                            compiled,
                            rawBinary,
                            tileDigest: initialTileDigest,
                            stateMachineIssues
                        } = await readOutlinesAndBinary();
                        // Start M's Node-side binary-vs-model verification as
                        // soon as `rawBinary` arrives so its CPU work overlaps
                        // M's `settleTiles` and all 4 peer windows.
                        const binaryCheckPromise = isReference
                            ? checkBinaryForWindow(window, rawBinary)
                            : null;
                        binaryCheckPromise?.catch(() => {});
                        const tileDigest = await settleTiles(initialTileDigest);
                        return {
                            window,
                            compiled,
                            rawBinary,
                            binaryCheckPromise,
                            compMs,
                            waitCMs,
                            outMs,
                            outlinePolls,
                            binMs,
                            tilesMs,
                            tilePolls,
                            run: JSON.stringify(compiled.editing),
                            outlinesHash: tileDigest.outlinesHash,
                            stateMachineIssues
                        };
                    })
                );
                const referenceRun = results[0].run;
                const referenceTilesHash = results[0].outlinesHash;
                const referenceSeedHash = results[0].compiled.seedHash;
                // Overlap M's CPU-heavy binary-vs-model verification with any
                // peer async editing-compile catch-up polling (independent once
                // `referenceRun` is captured).
                await Promise.all([
                    results[0].binaryCheckPromise ??
                        checkBinaryForWindow(windows[0], results[0].rawBinary),
                    ...results.slice(1).map(async (entry) => {
                        if (
                            !entry.compiled.error &&
                            entry.run === referenceRun
                        ) {
                            return;
                        }
                        const prevSeedHash = entry.compiled.seedHash ?? null;
                        // FG-5: wait in-page on `editingFontCompiled` so
                        // lagging peers resolve on the exact frame without
                        // Node-side `expect.poll` CDP round-trips.
                        entry.outlinePolls++;
                        const awaited = await withinTime(
                            readCompiledOutlines(entry.window.page, {
                                skipFreshCompile: true,
                                skipSeedHash: true,
                                awaitEditingOutlinesMatch: {
                                    expectedJson: referenceRun,
                                    timeoutMs: 60000
                                }
                            }),
                            180000,
                            `${entry.window.name}: awaiting its editing font`
                        );
                        entry.compiled = awaited;
                        entry.run = JSON.stringify(entry.compiled.editing);
                        if (
                            entry.compiled.error ||
                            entry.run !== referenceRun
                        ) {
                            const previews = await readPendingCascadePreviews(
                                entry.window.page
                            );
                            const why = `${await diagnoseStaleCompile(entry.window.page)}; cascade previews: ${previews.join(', ') || 'none'}`;
                            record(
                                `${label}: ${entry.window.name} stale compile: ${why}`
                            );
                            throw new Error(
                                `${label}: compiled outlines in ${entry.window.name} are stale\n${why}\n${entry.compiled.error ?? ''}\nediting ${entry.run}\nref     ${referenceRun}`
                            );
                        }
                        // Reuse the seedHash already computed on the converged
                        // model (saving a Playwright IPC + buildWorkerSeedDocumentSet
                        // + SHA-256), or compute it once if the initial read
                        // skipped it because compileReady was false.
                        const seedHash =
                            prevSeedHash ??
                            (await withinTime(
                                readWorkerSeedHash(entry.window.page),
                                60000,
                                `${entry.window.name}: reading its worker seed hash`
                            ));
                        entry.compiled = { ...entry.compiled, seedHash };
                        if (entry.outlinesHash !== referenceTilesHash) {
                            const refreshedTiles = await withinTime(
                                overviewTileDigest(
                                    entry.window.page,
                                    FUZZ_GLYPHS,
                                    FUZZ_COMPARE_LOCATION,
                                    { onlyFixedOutlines: true }
                                ),
                                60000,
                                `${entry.window.name}: refreshing its overview tile digest`
                            );
                            entry.outlinesHash = refreshedTiles.outlinesHash;
                        }
                    })
                ]);
                for (let index = 1; index < results.length; index++) {
                    const entry = results[index];
                    expect(
                        entry.run,
                        `${label}: compiled font in ${entry.window.name} differs from M`
                    ).toBe(referenceRun);
                    if (
                        !referenceTilesHash ||
                        entry.outlinesHash !== referenceTilesHash
                    ) {
                        // Fetch full serialized outlines on hash mismatch so
                        // failure diagnostics keep the exact per-glyph diff.
                        const [refFull, peerFull] = await Promise.all([
                            overviewTileState(
                                windows[0].page,
                                FUZZ_GLYPHS,
                                FUZZ_COMPARE_LOCATION,
                                { onlyFixedOutlines: true }
                            ),
                            overviewTileState(
                                entry.window.page,
                                FUZZ_GLYPHS,
                                FUZZ_COMPARE_LOCATION,
                                { onlyFixedOutlines: true }
                            )
                        ]);
                        const formatOutlines = (
                            list: Array<{
                                name: string;
                                outline: string | null;
                            }>
                        ) =>
                            JSON.stringify(
                                list.map(({ name, outline }) => ({
                                    name,
                                    outline
                                }))
                            );
                        expect(
                            formatOutlines(peerFull),
                            `${label}: overview outlines in ${entry.window.name} differ from M`
                        ).toBe(formatOutlines(refFull));
                        // If full outlines somehow matched despite differing
                        // hashes, still assert hash equality.
                        expect(
                            entry.outlinesHash,
                            `${label}: overview outline hash in ${entry.window.name} differs from M`
                        ).toBe(referenceTilesHash);
                    }
                }
                // Skip 4x redundant peer full WASM compiles + HarfBuzz analysis
                // when a peer's worker-seed document SHA-256 matches M's exact
                // seed hash (and its editing compile already matched M's); fall
                // back to full fresh compile + binary check on any mismatch.
                const mismatchedBinaryPeers = results
                    .slice(1)
                    .filter(
                        (entry) =>
                            !referenceSeedHash ||
                            entry.compiled.seedHash !== referenceSeedHash
                    );
                const tPeerBin = performance.now();
                if (mismatchedBinaryPeers.length > 0) {
                    await Promise.all(
                        mismatchedBinaryPeers.map(async (entry) => {
                            const peerRaw = await withinTime(
                                collectBinaryFacts(entry.window.page, {
                                    readOutlines: {
                                        text: FUZZ_TEXT,
                                        location: FUZZ_COMPARE_LOCATION
                                    }
                                }),
                                180000,
                                `${entry.window.name}: compiling its font fresh & collecting binary facts (seed hash fallback)`
                            );
                            const peerFresh = peerRaw.compiledOutlines ?? {
                                editing: null,
                                fresh: null,
                                error: peerRaw.error ?? 'not compiled'
                            };
                            expect(
                                peerFresh.error,
                                `${label}: fresh compile error in ${entry.window.name}`
                            ).toBeUndefined();
                            expect(
                                JSON.stringify(peerFresh.editing),
                                `${label}: compiled outlines in ${entry.window.name} against its own fresh compile`
                            ).toBe(JSON.stringify(peerFresh.fresh));
                            await checkBinaryForWindow(entry.window, peerRaw);
                        })
                    );
                }
                if (activeProfile) {
                    activeProfile.compositesMaxMs = Math.round(
                        Math.max(...results.map((r) => r.compMs))
                    );
                    activeProfile.waitCompileMaxMs = Math.round(
                        Math.max(...results.map((r) => r.waitCMs))
                    );
                    activeProfile.outlinesMaxMs = Math.round(
                        Math.max(...results.map((r) => r.outMs))
                    );
                    activeProfile.outlinesPolls = results.reduce(
                        (sum, r) => sum + r.outlinePolls,
                        0
                    );
                    activeProfile.binaryMs = Math.round(
                        results[0].binMs +
                            (mismatchedBinaryPeers.length > 0
                                ? performance.now() - tPeerBin
                                : 0)
                    );
                    activeProfile.peerBinaryFallbacks =
                        mismatchedBinaryPeers.length;
                    activeProfile.tilesMaxMs = Math.round(
                        Math.max(...results.map((r) => r.tilesMs))
                    );
                    activeProfile.tilesPolls = results.reduce(
                        (sum, r) => sum + r.tilePolls,
                        0
                    );
                }
                // Verify all 12 explicit state machines settled cleanly across
                // every window (FG-4: fused into each window's existing
                // `collectBinaryFacts` IPC on the clean fast path so 0 extra
                // round-trips run; polls up to 15s only if every issue is a
                // transient in-flight reconnect such as 15m 4008 token-expiry
                // or `transient-hold` / `readyBarrier=running`).
                const readStateMachineIssues = async (
                    targetWindows: FuzzWindow[] = windows
                ): Promise<string[]> =>
                    (
                        await Promise.all(
                            targetWindows.map(async (win) => {
                                const isLinked =
                                    win.name === 'L1' || win.name === 'L2';
                                const res = await collectBinaryFacts(win.page, {
                                    skipBinary: true,
                                    onlyStateMachines: {
                                        expectLinked: isLinked
                                    }
                                });
                                return (res.stateMachineIssues ?? []).map(
                                    (issue) => `${win.name}: ${issue}`
                                );
                            })
                        )
                    ).flat();
                const isTransientReconnectIssue = (
                    issue: string,
                    allIssues: string[]
                ) => {
                    const idleInboundMatch = issue.match(
                        /^([^:]+: adapter\[[^\]]+\])\.inboundFlush=idle\(\d+\)$/
                    );
                    if (idleInboundMatch) {
                        const prefix = idleInboundMatch[1];
                        return allIssues.some(
                            (other) =>
                                other.startsWith(`${prefix}.initialSync=`) &&
                                /\.initialSync=(?:idle|awaiting-pages|receiving-page)$/.test(
                                    other
                                )
                        );
                    }
                    return /(?:\.lifecycle=(?:connecting|authenticating|syncing|reconnecting)|\.outbound=transient-hold|\.initialSync=(?:idle|awaiting-pages|receiving-page)|\.transferActivity=active|\.workerRebaseline=(?:seeding-worker|rebaselining-visible|needs-visible-rebaseline)|\.glyphRevisionFeed=(?:collecting-snapshot|in-flight)|\.partedInbound=\d+|\.unsentRowsAwaitingRoomState=\d+|\.heldUntilLoaded=\d+|\.pendingOutboundPackets=\d+|\.(?:outboundFlush|inboundFlush)=scheduled\(\d+\)|\.outboundAckPending=\d+|autoCompile\.(?:isCompiling|loopRunning)=true|deferredFullCompile=armed|fontManager\.openSession=opening|fontManager\.workerCacheSync=syncing|readyBarrier=running|credentialRefresh=refreshing|transport\[[^\]]+\]=draining|transport\[[^\]]+\]\.outbox=sending|transport\[[^\]]+\]\.outboxPackets=\d+|catchUp\[[^\]]+\]=(?:in-flight|rerun-queued)|workerDocCacheState=(?:mutating|seeding)|docSyncChainState=syncing|storeFontJsonState=storing|replaceFlushState=flushing|walLoadState=loading|wal\.dbState=opening|wal\.(?:pendingCount|pendingDeletes|unpersisted|heldStaged)=\d+|windowSync\.heldUntilLoaded=\d+\([^)]*\)|windowSync\.missingGlyphHydration=(?:scheduled|in-flight|retry-waiting)|windowSync\.livePreviewSender=active|windowSync\.livePreviewReceiver=idle-draining|windowSync\.snapshotSend=sending|windowSync\.(?:outboundFlush|inboundFlush)=scheduled\(\d+\)|windowSync\.hydrationRequests=\d+|windowSync\.pendingHistoryTakeBacks=\d+|patchSync\.(?:heldGlyphRevisions|catchUpGuards|catchUpsInFlight|catchUpsPending|cloudDeliveryGates|heldStageChains|cloudEmitPersistsInFlight|_afterSyncDeferDepth|heldCloudDocs)=\d+|patchSync\.cloudHold=pending|patchSync\.(?:revisionsAwaitingFetch|lateRevisionsAwaitingFetch)=\d+\([^)]*\)|catchUpRefresh=coalescing|cloudPlugin\.openAsset=(?:opening|retry-scheduled|retrying)|cloudPlugin\.overviewHydration=hydrating|cloudPlugin\.catalogSync=(?:draining(?:\(queued\))?|idle\(queued\))|cloudPlugin\.catalogSync\.orphan=in-flight|cloudPlugin\.catalogProjection=(?:queued|flushing)|cloudPlugin\.residentClosure=(?:scheduled|running)|cloudPlugin\.relayedCloud=active\((?:connecting|reconnecting)\)|cloudPlugin\.relayedCloud\.offlineLevel=offline|cloudPlugin\.offlineEditLimit=offline|remoteCascadePreview\.(?:timer=armed|pending=\d+|toCheck=\d+)|fontManager\.cloudBadgeDelay=armed|fontManager\.editingCompileRunner=running|fontManager\.sparseHydration=hydrating|textRunEditor\.shapingDeferral=deferred|fontInfoManager\.tabRefreshSchedule=scheduled|outlineEditor\.keyboardPreviewCommit=committing|outlineEditor\.interpolationRequest=in-flight|glyphOverview\.fontModelSyncSchedule=(?:raf|timeout)|glyphOverview\.changedGlyphRefresh=scheduled|glyphOverview\.highlightScrollSync=retrying)$/.test(
                        issue
                    );
                };
                const allFusedStateMachines = results.every(
                    (entry) => entry.stateMachineIssues !== undefined
                );
                const stateMachineIssues = allFusedStateMachines
                    ? results.flatMap((entry) =>
                          (entry.stateMachineIssues ?? []).map(
                              (issue) => `${entry.window.name}: ${issue}`
                          )
                      )
                    : await readStateMachineIssues();
                if (stateMachineIssues.length > 0) {
                    if (
                        stateMachineIssues.every((issue) =>
                            isTransientReconnectIssue(issue, stateMachineIssues)
                        )
                    ) {
                        const pollWindows = allFusedStateMachines
                            ? results
                                  .filter(
                                      (entry) =>
                                          (entry.stateMachineIssues?.length ??
                                              0) > 0
                                  )
                                  .map((entry) => entry.window)
                            : windows;
                        await expect
                            .poll(() => readStateMachineIssues(pollWindows), {
                                timeout: 15000,
                                intervals: [25, 50, 75, 100, 150],
                                message: `${label}: explicit state machines did not settle cleanly after transient reconnect`
                            })
                            .toEqual([]);
                    } else {
                        expect(
                            stateMachineIssues,
                            `${label}: explicit state machines did not settle cleanly`
                        ).toEqual([]);
                    }
                }
                return snapshot;
            };
            const paintTiles = async () => {
                await Promise.all(
                    windows.map((window) =>
                        paintOverviewTiles(window.page, FUZZ_GLYPHS)
                    )
                );
            };

            record('setup: baseline');
            let snapshot = await checkAll('baseline');

            // ── Edit generators ──────────────────────────────────────────
            const outlineEdit = (glyph: string): FuzzEdit => {
                const station = pick(FUZZ_STATIONS).id;
                const shapes = (snapshot.glyphs[glyph] as any)[station].shapes;
                const shape = Math.floor(random() * shapes.length);
                return {
                    kind: 'outline',
                    glyph,
                    master: station,
                    shape,
                    node: Math.floor(random() * shapes[shape].nodes.length),
                    // A keyed glyph’s sidebearings follow its key, so its
                    // points move only vertically.
                    dx: KEYED_GLYPHS.has(glyph) ? 0 : delta(30),
                    dy: delta(30)
                };
            };
            const anchorEdit = (glyph: string): FuzzEdit => {
                const master = pick(FUZZ_STATIONS).id;
                const preferred = FUZZ_MARKS.includes(glyph) ? '_top' : 'top';
                const names: string[] = (
                    (snapshot.glyphs[glyph] as any)?.[master]?.anchors ?? []
                ).map((anchor: any) => anchor[0]);
                const anchor =
                    names.includes(preferred) || !names.length
                        ? preferred
                        : pick(names);
                return {
                    kind: 'anchor',
                    glyph,
                    master,
                    anchor,
                    dx: delta(40),
                    dy: delta(40)
                };
            };
            const widthEdit = (glyph: string): FuzzEdit => ({
                kind: 'width',
                glyph,
                master: pick(FUZZ_STATIONS).id,
                dw: delta(40)
            });
            const kernPairKey = () =>
                random() < 0.5
                    ? pick(FUZZ_KERN_PAIRS)
                    : `${random() < 0.2 ? '@L' : pick(FUZZ_PAIR_GLYPHS)}:${random() < 0.2 ? '@A' : pick(FUZZ_PAIR_GLYPHS)}`;
            const kernEdit = (): FuzzEdit => {
                const station = pick(FUZZ_STATIONS).id;
                const rtl = random() < 0.2;
                // Occasionally write an explicit 0 glyph-pair exception over a
                // non-zero group pair (`@L:a` or `o:@A`) so explicit 0 kerning
                // is exercised in both Y.Doc sync and compiled GPOS.
                if (!rtl && random() < 0.15) {
                    const zeroCandidates: string[] = [];
                    if (snapshot.kerning[station]?.['@L:a']) {
                        zeroCandidates.push('l:a');
                    }
                    if (snapshot.kerning[station]?.['o:@A']) {
                        zeroCandidates.push('o:a');
                    }
                    const chosen = zeroCandidates.find(
                        (candidate) =>
                            snapshot.kerning[station]?.[candidate] !== 0
                    );
                    if (chosen) {
                        return {
                            kind: 'kern',
                            master: station,
                            pair: chosen,
                            value: 0
                        };
                    }
                }
                // Right-to-left kerning is for Arabic glyphs only.
                const pair = rtl ? pick(FUZZ_RTL_KERN_PAIRS) : kernPairKey();
                const current =
                    (rtl ? snapshot.kerningRtl : snapshot.kerning)[station]?.[
                        pair
                    ] ?? 0;
                return {
                    kind: 'kern',
                    master: station,
                    pair,
                    value: current + delta(8) * 10,
                    ...(rtl ? { rtl } : {})
                };
            };
            const kernDeleteEdit = (): FuzzEdit => {
                const station = pick(FUZZ_STATIONS).id;
                const rtl = random() < 0.2;
                const pairs = Object.keys(
                    (rtl ? snapshot.kerningRtl : snapshot.kerning)[station] ??
                        {}
                );
                if (!pairs.length) {
                    return kernEdit();
                }
                return {
                    kind: 'kern-delete',
                    master: station,
                    pair: pick(pairs),
                    ...(rtl ? { rtl } : {})
                };
            };
            const kernGroupEdit = (): FuzzEdit => {
                const side = pick(['first', 'second'] as const);
                // Occasionally toggle Arabic `reh-ar` in the RTL kerning groups
                // (`ALEF` on first side, `BEH` on second side).
                if (random() < 0.25) {
                    const group = side === 'first' ? 'ALEF' : 'BEH';
                    const glyph = 'reh-ar';
                    const members = snapshot.groups[side]?.[group] ?? [];
                    return {
                        kind: 'kern-group',
                        master: FUZZ_STATIONS[0].id,
                        glyph,
                        group,
                        include: !members.includes(glyph),
                        side
                    };
                }
                // `L` and `A` are kerned; the fuzz's own groups are not, so
                // deleting them leaves no pair without its group.
                const group = pick(
                    side === 'first' ? ['L', 'L', 'N'] : ['A', 'A', 'B']
                );
                const glyph = pick([...FUZZ_GROUP_GLYPHS, 'o', 'p', 'q']);
                const members = snapshot.groups[side]?.[group] ?? [];
                return {
                    kind: 'kern-group',
                    master: FUZZ_STATIONS[0].id,
                    glyph,
                    group,
                    include: !members.includes(glyph),
                    side
                };
            };
            const kernGroupDeleteEdit = (): FuzzEdit => {
                const own = (['first', 'second'] as const).flatMap((side) =>
                    Object.keys(snapshot.groups[side] ?? {})
                        .filter((group) => group === 'N' || group === 'B')
                        .map((group) => ({ side, group }))
                );
                if (!own.length) {
                    return kernGroupEdit();
                }
                const { side, group } = pick(own);
                return {
                    kind: 'kern-group-delete',
                    master: FUZZ_STATIONS[0].id,
                    side,
                    group
                };
            };
            const featureEdit = (): FuzzEdit => ({
                kind: 'feature',
                master: FUZZ_STATIONS[0].id,
                value: Math.floor(random() * 1_000_000)
            });
            const unicodeEdit = (): FuzzEdit => ({
                kind: 'unicode',
                master: FUZZ_STATIONS[0].id,
                glyph: FUZZ_UNICODE_GLYPH,
                add: !(snapshot.catalog[FUZZ_UNICODE_GLYPH] ?? []).includes(
                    FUZZ_EXTRA_CODEPOINT
                )
            });
            const alignEdit = (): FuzzEdit => {
                const glyph = pick(FUZZ_COMPOSITES);
                const station = pick(FUZZ_STATIONS).id;
                const shapes = (snapshot.glyphs[glyph] as any)[station].shapes;
                return {
                    kind: 'align',
                    glyph,
                    master: station,
                    automatic: !shapes.every((shape: any) => shape.automatic)
                };
            };

            // ── Extended edits: structure, components, drawings, font ────
            const shapesOf = (glyph: string, station: string): any[] =>
                (snapshot.glyphs[glyph] as any)?.[station]?.shapes ?? [];
            const indexesWhere = (
                glyph: string,
                test: (shape: any) => boolean
            ) =>
                shapesOf(glyph, 'M1')
                    .map((shape, index) => (test(shape) ? index : -1))
                    .filter((index) => index >= 0);
            const contoursOf = (glyph: string) =>
                indexesWhere(glyph, (shape) => !!shape.nodes);
            const componentsOf = (glyph: string) =>
                indexesWhere(glyph, (shape) => !!shape.reference);
            const anchorNamesOf = (glyph: string): string[] =>
                ((snapshot.glyphs[glyph] as any)?.M1?.anchors ?? []).map(
                    (anchor: any) => anchor[0]
                );
            const layersOf = (glyph: string): Record<string, any[]> =>
                (snapshot.props[glyph] as any)?.layers ?? {};
            const P = FUZZ_STRUCTURE_GLYPH;
            const Q = FUZZ_COMPONENT_GLYPH;
            const contourAddEdit = (): FuzzEdit => {
                const x = 140 + Math.floor(random() * 160);
                const y = 540 + Math.floor(random() * 80);
                return {
                    kind: 'contour-add',
                    glyph: P,
                    master: pick(FUZZ_STATIONS).id,
                    rect: [
                        x,
                        y,
                        x + 30 + Math.floor(random() * 50),
                        y + 30 + Math.floor(random() * 40)
                    ],
                    ...(random() < 0.35 ? { quadratic: true } : {})
                };
            };
            const pathBooleanEdit = (): FuzzEdit => {
                const x = 140 + Math.floor(random() * 140);
                const y = 520 + Math.floor(random() * 60);
                return {
                    kind: 'path-boolean',
                    glyph: P,
                    master: pick(FUZZ_STATIONS).id,
                    op: pick(['union', 'difference'] as const),
                    rects: [
                        [x, y, x + 70, y + 70],
                        [x + 35, y + 25, x + 105, y + 95]
                    ]
                };
            };
            const nodeEdit = (
                kind: 'node-insert' | 'node-remove' | 'smooth'
            ): FuzzEdit => {
                if (kind === 'node-remove') {
                    // Only remove Line nodes (never OffCurve/Curve) so cubic
                    // curves on P never lose a single handle.
                    const removable: Array<{ shape: number; node: number }> =
                        [];
                    for (const shape of contoursOf(P)) {
                        const nodes: any[] = shapesOf(P, 'M1')[shape].nodes;
                        const onCurves = nodes.filter(
                            (n) => n[2] !== 'O'
                        ).length;
                        if (onCurves <= 3) continue;
                        nodes.forEach((n, idx) => {
                            const prev =
                                nodes[(idx - 1 + nodes.length) % nodes.length];
                            const next = nodes[(idx + 1) % nodes.length];
                            if (
                                n[2] === 'L' &&
                                prev[2] !== 'O' &&
                                next[2] !== 'O'
                            ) {
                                removable.push({ shape, node: idx });
                            }
                        });
                    }
                    if (!removable.length) {
                        return contourAddEdit();
                    }
                    const chosen = pick(removable);
                    return {
                        kind,
                        glyph: P,
                        master: pick(FUZZ_STATIONS).id,
                        shape: chosen.shape,
                        node: chosen.node
                    };
                }
                if (kind === 'node-insert') {
                    // Only insert a Line node before a Line node whose
                    // predecessor is not OffCurve, so cubic segments stay intact.
                    const insertable: Array<{ shape: number; node: number }> =
                        [];
                    for (const shape of contoursOf(P)) {
                        const nodes: any[] = shapesOf(P, 'M1')[shape].nodes;
                        nodes.forEach((n, idx) => {
                            const prev =
                                nodes[(idx - 1 + nodes.length) % nodes.length];
                            if (n[2] === 'L' && prev[2] !== 'O') {
                                insertable.push({ shape, node: idx });
                            }
                        });
                    }
                    if (!insertable.length) {
                        return contourAddEdit();
                    }
                    const chosen = pick(insertable);
                    return {
                        kind,
                        glyph: P,
                        master: pick(FUZZ_STATIONS).id,
                        shape: chosen.shape,
                        node: chosen.node
                    };
                }
                const contours = contoursOf(P);
                if (!contours.length) {
                    return contourAddEdit();
                }
                const shape = pick(contours);
                const nodes: any[] = shapesOf(P, 'M1')[shape].nodes;
                const candidates = nodes
                    .map((n, idx) => (n[2] !== 'O' ? idx : -1))
                    .filter((idx) => idx >= 0);
                return {
                    kind,
                    glyph: P,
                    master: pick(FUZZ_STATIONS).id,
                    shape,
                    node: candidates.length
                        ? pick(candidates)
                        : Math.floor(random() * nodes.length)
                };
            };
            const segmentCurveEdit = (): FuzzEdit => {
                // Convert a horizontal line segment on P to a cubic curve with
                // a deterministic Y-bow on its two OffCurve handles.
                const candidates: Array<{ shape: number; segment: number }> =
                    [];
                for (const shape of contoursOf(P)) {
                    const shapeObj = shapesOf(P, 'M1')[shape];
                    const nodes: any[] = shapeObj.nodes ?? [];
                    const n = nodes.length;
                    const firstOn = nodes.findIndex((node) => node[2] !== 'O');
                    if (firstOn < 0 || n < 3) continue;
                    const steps = shapeObj.closed !== false ? n : n - 1;
                    let prev = nodes[firstOn];
                    let segIdx = 0;
                    let sawOff = false;
                    for (let s = 1; s <= steps; s += 1) {
                        const cur = nodes[(firstOn + s) % n];
                        if (cur[2] === 'O') {
                            sawOff = true;
                            continue;
                        }
                        if (
                            !sawOff &&
                            cur[2] === 'L' &&
                            Math.abs(prev[1] - cur[1]) < 1e-3 &&
                            Math.abs(prev[0] - cur[0]) >= 20
                        ) {
                            candidates.push({ shape, segment: segIdx });
                        }
                        prev = cur;
                        segIdx += 1;
                        sawOff = false;
                    }
                }
                if (!candidates.length) {
                    return contourAddEdit();
                }
                const chosen = pick(candidates);
                return {
                    kind: 'segment-curve',
                    glyph: P,
                    master: pick(FUZZ_STATIONS).id,
                    shape: chosen.shape,
                    segment: chosen.segment,
                    bow: pick([-20, 20])
                };
            };
            const contourEdit = (
                kind: 'contour-remove' | 'contour-reverse' | 'contour-open'
            ): FuzzEdit => {
                const contours = contoursOf(P);
                if (
                    !contours.length ||
                    (kind === 'contour-remove' && contours.length < 2)
                ) {
                    return contourAddEdit();
                }
                const shape = pick(contours);
                const master = pick(FUZZ_STATIONS).id;
                return kind === 'contour-open'
                    ? {
                          kind,
                          glyph: P,
                          master,
                          shape,
                          closed: shapesOf(P, 'M1')[shape].closed === false
                      }
                    : { kind, glyph: P, master, shape };
            };
            const transformEdit = (): FuzzEdit => ({
                kind: 'transform',
                glyph: pick([P, 'a', 'o']),
                master: pick(FUZZ_STATIONS).id,
                op: pick(['scale', 'rotate', 'flip'] as const)
            });
            const nudgeEdit = (): FuzzEdit => {
                const target = pick([
                    'point',
                    'point',
                    'anchor',
                    'component'
                ] as const);
                const key = pick([
                    'ArrowLeft',
                    'ArrowRight',
                    'ArrowUp',
                    'ArrowDown'
                ] as const);
                const master = pick(FUZZ_STATIONS).id;
                const shift = random() < 0.3;
                const manualComponents = componentsOf(Q).filter(
                    (index) => !shapesOf(Q, master)[index]?.automatic
                );
                if (target === 'component' && manualComponents.length) {
                    return {
                        kind: 'nudge',
                        glyph: Q,
                        master,
                        target,
                        shape: pick(manualComponents),
                        index: 0,
                        key,
                        shift
                    };
                }
                const withAnchors = [P, 'a', 'o', ...FUZZ_MARKS].filter(
                    (glyph) => anchorNamesOf(glyph).length
                );
                if (target === 'anchor' && withAnchors.length) {
                    return {
                        kind: 'nudge',
                        glyph: pick(withAnchors),
                        master,
                        target,
                        shape: 0,
                        index: 0,
                        key,
                        shift
                    };
                }
                const glyph = pick(
                    [P, 'a', 'o', ...FUZZ_MARKS].filter(
                        (name) => contoursOf(name).length
                    )
                );
                const shape = pick(contoursOf(glyph));
                const nodes = shapesOf(glyph, 'M1')[shape].nodes;
                const index = Math.floor(random() * nodes.length);
                const nodeTuple =
                    shapesOf(glyph, master)?.[shape]?.nodes?.[index] ??
                    nodes[index];
                const nodeType = Array.isArray(nodeTuple)
                    ? nodeTuple[2]
                    : nodeTuple?.nodetype;
                // A 1-unit nudge on a cubic OffCurve handle (snapshot tuple
                // tag 'O') shifts its TrueType quadratic control point by
                // <= 0.75 units and can round to 0 in integer glyf coordinates;
                // use a 10-unit shift nudge on OffCurve handles so
                // confirmEditChanged always sees a real binary outline change
                // without weakening the assertion.
                const pointShift =
                    shift || nodeType === 'O' || nodeType === 'OffCurve';
                return {
                    kind: 'nudge',
                    glyph,
                    master,
                    target: 'point',
                    shape,
                    index,
                    key,
                    shift: pointShift
                };
            };
            const componentAddEdit = (): FuzzEdit => ({
                kind: 'component-add',
                glyph: Q,
                master: pick(FUZZ_STATIONS).id,
                reference: pick(['a', 'o', 'l', 'dotaccentcomb', 'acutecomb']),
                x: Math.floor(random() * 400),
                y: Math.floor(random() * 200) - 100
            });
            const componentEdit = (
                kind:
                    | 'component-remove'
                    | 'component-swap'
                    | 'component-decompose'
                    | 'component-transform'
            ): FuzzEdit => {
                const components = componentsOf(Q);
                if (
                    !components.length ||
                    (kind === 'component-remove' && components.length < 2)
                ) {
                    return componentAddEdit();
                }
                const shape = pick(components);
                const master = pick(FUZZ_STATIONS).id;
                if (kind === 'component-swap') {
                    const current = shapesOf(Q, 'M1')[shape].reference;
                    return {
                        kind,
                        glyph: Q,
                        master,
                        shape,
                        reference: pick(
                            ['a', 'o', 'l', 'n'].filter(
                                (name) => name !== current
                            )
                        )
                    };
                }
                if (kind === 'component-transform') {
                    const currentScale =
                        shapesOf(Q, master)[shape]?.scale?.[0] ?? 1;
                    const scaleChoices = [0.9, 1, 1.1].filter(
                        (s) => Math.abs(s - currentScale) > 1e-6
                    );
                    const includeAffine = random() < 0.35;
                    return {
                        kind,
                        glyph: Q,
                        master,
                        shape,
                        dx: delta(30),
                        dy: delta(30),
                        scale: pick(
                            scaleChoices.length ? scaleChoices : [0.9, 1.1]
                        ),
                        ...(includeAffine
                            ? {
                                  scaleY: pick([0.85, 1, 1.15]),
                                  rotation: pick([-10, 0, 10]),
                                  skew: pick([
                                      [0, 0],
                                      [5, 0],
                                      [0, -5]
                                  ] as Array<[number, number]>)
                              }
                            : {})
                    };
                }
                return { kind, glyph: Q, master, shape };
            };
            const shapeReorderEdit = (): FuzzEdit => {
                const moves: Array<{
                    glyph: string;
                    shape: number;
                    command: 'forward' | 'backward';
                }> = [];
                for (const glyph of [P, Q]) {
                    const count = shapesOf(glyph, 'M1').length;
                    if (count < 2) {
                        continue;
                    }
                    for (let shape = 0; shape < count; shape += 1) {
                        for (const command of [
                            'forward',
                            'backward'
                        ] as const) {
                            const neighbor =
                                command === 'forward' ? shape + 1 : shape - 1;
                            if (neighbor < 0 || neighbor >= count) {
                                continue;
                            }
                            const differs = FUZZ_STATIONS.some((station) => {
                                const shapes = shapesOf(glyph, station.id);
                                return (
                                    JSON.stringify(shapes[shape]) !==
                                    JSON.stringify(shapes[neighbor])
                                );
                            });
                            if (differs) {
                                moves.push({ glyph, shape, command });
                            }
                        }
                    }
                }
                if (!moves.length) {
                    return contourAddEdit();
                }
                const move = pick(moves);
                return {
                    kind: 'shape-reorder',
                    glyph: move.glyph,
                    master: pick(FUZZ_STATIONS).id,
                    shape: move.shape,
                    command: move.command
                };
            };
            const guideEdit = (): FuzzEdit => {
                const scope = pick(['drawing', 'station'] as const);
                const master = pick(FUZZ_STATIONS).id;
                const guides: any[] =
                    scope === 'drawing'
                        ? ((snapshot.glyphs[P] as any)?.[master]?.guides ?? [])
                        : (((snapshot.font as any).stations ?? []).find(
                              (station: any) => station.id === master
                          )?.guides ?? []);
                const op: 'add' | 'move' | 'remove' = !guides.length
                    ? 'add'
                    : pick(['add', 'move', 'move', 'remove'] as const);
                const index =
                    op === 'add' ? 0 : Math.floor(random() * guides.length);
                return {
                    kind: 'guide',
                    scope,
                    ...(scope === 'drawing' ? { glyph: P } : {}),
                    master,
                    op,
                    index,
                    name: `g${Math.floor(random() * 100)}`,
                    x: 50 + Math.floor(random() * 400),
                    y: Math.floor(random() * 600) - 100,
                    angle: pick([0, 45, 90, 135])
                };
            };
            // Anchors the composites do not depend on.
            const ownAnchors = (glyph: string) =>
                anchorNamesOf(glyph).filter(
                    (name) => name !== 'top' && name !== '_top'
                );
            const anchorAddEdit = (): FuzzEdit => {
                const glyph = pick([P, 'o']);
                const free = ['bottom', 'ogonek', 'center'].filter(
                    (name) => !anchorNamesOf(glyph).includes(name)
                );
                if (!free.length) {
                    return anchorEdit(glyph);
                }
                return {
                    kind: 'anchor-add',
                    glyph,
                    master: pick(FUZZ_STATIONS).id,
                    name: pick(free),
                    x: 100 + Math.floor(random() * 200),
                    y: Math.floor(random() * 100) - 50
                };
            };
            const anchorChangeEdit = (
                kind: 'anchor-remove' | 'anchor-rename'
            ): FuzzEdit => {
                const candidates = [P, 'o'].filter(
                    (glyph) => ownAnchors(glyph).length
                );
                if (!candidates.length) {
                    return anchorAddEdit();
                }
                const glyph = pick(candidates);
                const name = pick(ownAnchors(glyph));
                const master = pick(FUZZ_STATIONS).id;
                if (kind === 'anchor-remove') {
                    return { kind, glyph, master, name };
                }
                const to = ['bottom', 'ogonek', 'center'].find(
                    (candidate) => !anchorNamesOf(glyph).includes(candidate)
                );
                return to
                    ? { kind, glyph, master, name, to }
                    : { kind: 'anchor-remove', glyph, master, name };
            };
            const glyphPropertyEdit = (): FuzzEdit => {
                const glyph = pick([P, Q, 'o', 'l']);
                const props = (snapshot.props[glyph] ?? {}) as any;
                const property = pick(
                    glyph === P || glyph === Q
                        ? (['category', 'production_name', 'exported'] as const)
                        : (['category', 'production_name'] as const)
                );
                // Non-builtin categories such as "Component" normalize to
                // `{ Custom: "Component" }` on the model, so unwrap Custom
                // before filtering to avoid picking a no-op repeat.
                const currentCategory =
                    typeof props.category === 'string'
                        ? props.category
                        : props.category &&
                            typeof props.category === 'object' &&
                            typeof props.category.Custom === 'string'
                          ? props.category.Custom
                          : null;
                const value =
                    property === 'exported'
                        ? !props.exported
                        : property === 'category'
                          ? pick(
                                ['Base', 'Ligature', 'Component'].filter(
                                    (category) => category !== currentCategory
                                )
                            )
                          : props.production_name
                            ? null
                            : `fuzz${glyph}${Math.floor(random() * 100)}`;
                return {
                    kind: 'glyph-property',
                    glyph,
                    master: FUZZ_STATIONS[0].id,
                    property,
                    value
                };
            };
            const metricsKeyEdit = (): FuzzEdit => {
                const side = pick(['left', 'right'] as const);
                const scope = pick(['glyph', 'drawing'] as const);
                const master = pick(FUZZ_STATIONS).id;
                const pProps = (snapshot.props[P] ?? {}) as any;
                const current =
                    scope === 'drawing'
                        ? pProps.layers?.[master]?.[side === 'left' ? 4 : 5]
                        : pProps[`${side}MetricsKey`];
                const nextValue = current
                    ? null
                    : scope === 'drawing'
                      ? '==o'
                      : '=o';
                return {
                    kind: 'metrics-key',
                    glyph: P,
                    master,
                    side,
                    scope,
                    value: nextValue
                };
            };
            const freeDrawingEdit = (): FuzzEdit => {
                const free = Object.entries(layersOf(P))
                    .filter(([, layer]) => layer[0] === 'FreeFloating')
                    .map(([id, layer]) => ({ id, wght: layer[2]?.wght }));
                const used = new Set(free.map((layer) => layer.wght));
                const open = [300, 500, 700].filter((wght) => !used.has(wght));
                const op = !free.length
                    ? 'add'
                    : pick(
                          open.length
                              ? (['add', 'remove', 'edit', 'edit'] as const)
                              : (['remove', 'edit', 'edit'] as const)
                      );
                const chosen = op === 'add' ? null : pick(free);
                return {
                    kind: 'free-drawing',
                    glyph: P,
                    master: FUZZ_STATIONS[0].id,
                    op,
                    wght: op === 'add' ? pick(open) : chosen!.wght,
                    drawing: chosen?.id ?? null,
                    dx: delta(30),
                    dy: delta(30)
                };
            };
            const backgroundEdit = (): FuzzEdit => {
                const master = pick(FUZZ_STATIONS).id;
                const backgroundId = layersOf(P)[master]?.[3];
                const filled =
                    !!backgroundId &&
                    shapesOf(P, backgroundId).some(
                        (shape) => (shape.nodes ?? []).length
                    );
                return {
                    kind: 'background',
                    glyph: P,
                    master,
                    op: filled
                        ? pick(['add', 'edit', 'edit', 'clear'] as const)
                        : 'add',
                    dx: delta(30),
                    dy: delta(30)
                };
            };
            const variationEdit = (): FuzzEdit => {
                const has = ((snapshot.props[P] as any)?.variations ?? [])
                    .length;
                return {
                    kind: 'variation',
                    glyph: P,
                    master: pick(FUZZ_STATIONS).id,
                    op: has ? pick(['remove', 'edit', 'edit'] as const) : 'add',
                    min: pick([500, 600, 700]),
                    dx: delta(30),
                    dy: delta(30)
                };
            };
            const newGlyphs = () =>
                Object.entries(snapshot.glyphs)
                    .filter(
                        ([name, layers]) =>
                            name.startsWith(FUZZ_NEW_GLYPH_PREFIX) &&
                            layers !== null
                    )
                    .map(([name]) => name);
            const freshGlyphName = () =>
                `${FUZZ_NEW_GLYPH_PREFIX}g${Math.floor(random() * 1_000_000)}`;
            const glyphLifecycleEdit = (): FuzzEdit => {
                const existing = newGlyphs();
                const op = !existing.length
                    ? 'glyph-add'
                    : pick([
                          'glyph-add',
                          'glyph-rename',
                          'glyph-delete'
                      ] as const);
                const master = FUZZ_STATIONS[0].id;
                if (op === 'glyph-add') {
                    return { kind: op, master, name: freshGlyphName() };
                }
                const name = pick(existing);
                return op === 'glyph-rename'
                    ? { kind: op, master, name, to: freshGlyphName() }
                    : { kind: op, master, name };
            };
            const featureListEdit = (): FuzzEdit => ({
                kind: 'feature-list',
                master: FUZZ_STATIONS[0].id,
                op: (snapshot.featureSet as any)?.tags?.includes(
                    FUZZ_EXTRA_FEATURE[0]
                )
                    ? pick(['remove', 'move'] as const)
                    : 'add'
            });
            const featurePrefixEdit = (): FuzzEdit => ({
                kind: 'feature-prefix',
                master: FUZZ_STATIONS[0].id,
                value: Math.floor(random() * 1_000_000)
            });
            const featureClassEdit = (): FuzzEdit => {
                const picked = ['a', 'o', 'l', P, Q].filter(
                    () => random() < 0.5
                );
                let members = picked.length ? picked : ['a'];
                const current = String(
                    (snapshot.featureSet as any)?.classes?.fuzz ?? ''
                );
                if (members.join(' ') === current) {
                    members = members.includes('l')
                        ? members.filter((glyph) => glyph !== 'l')
                        : [...members, 'l'];
                    if (!members.length) {
                        members = ['l'];
                    }
                }
                return {
                    kind: 'feature-class',
                    master: FUZZ_STATIONS[0].id,
                    members
                };
            };
            const stationMetricEdit = (): FuzzEdit => {
                const master = pick(FUZZ_STATIONS).id;
                const key = pick([
                    'XHeight',
                    'CapHeight',
                    'Ascender',
                    'XHeight overshoot'
                ]);
                const station = ((snapshot.font as any).stations ?? []).find(
                    (item: any) => item.id === master
                );
                return {
                    kind: 'station-metric',
                    master,
                    key,
                    value: (station?.metrics?.[key] ?? 0) + delta(20)
                };
            };
            const instanceEdit = (): FuzzEdit => {
                const instances = ((snapshot.font as any).instances ??
                    []) as any[];
                const op = !instances.length
                    ? 'add'
                    : pick(['add', 'edit', 'edit', 'remove'] as const);
                const chosen = op === 'add' ? null : pick(instances);
                const currentWght = chosen?.location?.wght;
                const wghtChoices = [100, 200, 300, 400, 500, 600, 700, 800];
                const wght =
                    op === 'edit'
                        ? pick(
                              wghtChoices.filter(
                                  (value) => value !== currentWght
                              )
                          )
                        : pick(wghtChoices);
                return {
                    kind: 'instance',
                    master: FUZZ_STATIONS[0].id,
                    op,
                    id:
                        op === 'add'
                            ? `fuzz-${Math.floor(random() * 1_000_000)}`
                            : chosen.id,
                    wght
                };
            };
            const fontInfoEdit = (): FuzzEdit => {
                const field = pick(['designer', 'version', 'vendor'] as const);
                let value = 1 + Math.floor(random() * 999);
                const matchesCurrent = (candidate: number): boolean => {
                    const currentInfo = snapshot?.font?.info as
                        | {
                              vendor?: string | null;
                              version?: [number, number];
                              designer?: { dflt?: string };
                          }
                        | undefined;
                    if (field === 'vendor') {
                        return (
                            currentInfo?.vendor ===
                            `FZ${String(candidate % 100).padStart(2, '0')}`
                        );
                    }
                    if (field === 'version') {
                        const cur = currentInfo?.version;
                        return (
                            Array.isArray(cur) && cur[1] === candidate % 1000
                        );
                    }
                    return currentInfo?.designer?.dflt === `Fuzz ${candidate}`;
                };
                if (matchesCurrent(value)) {
                    value = (value % 999) + 1;
                }
                return {
                    kind: 'font-info',
                    master: FUZZ_STATIONS[0].id,
                    field,
                    value
                };
            };

            // Weight of each kind of edit; the first ten keep about half.
            const EDIT_TABLE: Array<{
                kinds: string[];
                weight: number;
                make: () => FuzzEdit;
            }> = [
                {
                    kinds: ['outline'],
                    weight: 15,
                    make: () => outlineEdit(pick(FUZZ_OUTLINE_GLYPHS))
                },
                {
                    kinds: ['anchor'],
                    weight: 10,
                    make: () =>
                        anchorEdit(
                            pick([...FUZZ_BASES_WITH_TOP, ...FUZZ_MARKS])
                        )
                },
                {
                    kinds: ['width'],
                    weight: 6,
                    make: () => widthEdit(pick(FUZZ_WIDTH_GLYPHS))
                },
                { kinds: ['kern'], weight: 6, make: kernEdit },
                { kinds: ['kern-delete'], weight: 2, make: kernDeleteEdit },
                { kinds: ['kern-group'], weight: 3, make: kernGroupEdit },
                { kinds: ['feature'], weight: 2, make: featureEdit },
                { kinds: ['unicode'], weight: 2, make: unicodeEdit },
                { kinds: ['align'], weight: 4, make: alignEdit },
                {
                    kinds: ['node-insert'],
                    weight: 2,
                    make: () => nodeEdit('node-insert')
                },
                {
                    kinds: ['node-remove'],
                    weight: 2,
                    make: () => nodeEdit('node-remove')
                },
                {
                    kinds: ['smooth'],
                    weight: 1,
                    make: () => nodeEdit('smooth')
                },
                {
                    kinds: ['segment-curve'],
                    weight: 2,
                    make: segmentCurveEdit
                },
                { kinds: ['contour-add'], weight: 2, make: contourAddEdit },
                { kinds: ['path-boolean'], weight: 1, make: pathBooleanEdit },
                {
                    kinds: ['contour-remove'],
                    weight: 1,
                    make: () => contourEdit('contour-remove')
                },
                {
                    kinds: ['contour-reverse'],
                    weight: 1,
                    make: () => contourEdit('contour-reverse')
                },
                {
                    kinds: ['contour-open'],
                    weight: 1,
                    make: () => contourEdit('contour-open')
                },
                { kinds: ['transform'], weight: 2, make: transformEdit },
                { kinds: ['nudge'], weight: 3, make: nudgeEdit },
                { kinds: ['component-add'], weight: 2, make: componentAddEdit },
                {
                    kinds: ['component-remove'],
                    weight: 1,
                    make: () => componentEdit('component-remove')
                },
                {
                    kinds: ['component-swap'],
                    weight: 1,
                    make: () => componentEdit('component-swap')
                },
                {
                    kinds: ['component-decompose'],
                    weight: 1,
                    make: () => componentEdit('component-decompose')
                },
                {
                    kinds: ['component-transform'],
                    weight: 1,
                    make: () => componentEdit('component-transform')
                },
                {
                    kinds: ['shape-reorder'],
                    weight: 1,
                    make: shapeReorderEdit
                },
                { kinds: ['guide'], weight: 2, make: guideEdit },
                { kinds: ['anchor-add'], weight: 1, make: anchorAddEdit },
                {
                    kinds: ['anchor-remove'],
                    weight: 1,
                    make: () => anchorChangeEdit('anchor-remove')
                },
                {
                    kinds: ['anchor-rename'],
                    weight: 1,
                    make: () => anchorChangeEdit('anchor-rename')
                },
                {
                    kinds: ['glyph-property'],
                    weight: 2,
                    make: glyphPropertyEdit
                },
                { kinds: ['metrics-key'], weight: 1, make: metricsKeyEdit },
                { kinds: ['free-drawing'], weight: 2, make: freeDrawingEdit },
                { kinds: ['background'], weight: 2, make: backgroundEdit },
                { kinds: ['variation'], weight: 2, make: variationEdit },
                {
                    kinds: ['glyph-add', 'glyph-rename', 'glyph-delete'],
                    weight: 2,
                    make: glyphLifecycleEdit
                },
                {
                    kinds: ['kern-group-delete'],
                    weight: 1,
                    make: kernGroupDeleteEdit
                },
                { kinds: ['feature-list'], weight: 1, make: featureListEdit },
                {
                    kinds: ['feature-prefix'],
                    weight: 1,
                    make: featurePrefixEdit
                },
                { kinds: ['feature-class'], weight: 1, make: featureClassEdit },
                {
                    kinds: ['station-metric'],
                    weight: 2,
                    make: stationMetricEdit
                },
                { kinds: ['instance'], weight: 1, make: instanceEdit },
                { kinds: ['font-info'], weight: 1, make: fontInfoEdit }
            ];
            const editTable = FUZZ_KINDS
                ? EDIT_TABLE.filter((entry) =>
                      entry.kinds.some((kind) => FUZZ_KINDS!.has(kind))
                  )
                : EDIT_TABLE;
            if (!editTable.length) {
                throw new Error(
                    `FUZZ_KINDS matches no edit: ${[...FUZZ_KINDS!].join(', ')}`
                );
            }
            const totalWeight = editTable.reduce(
                (sum, entry) => sum + entry.weight,
                0
            );
            const randomEdit = (): FuzzEdit => {
                let roll = random() * totalWeight;
                for (const entry of editTable) {
                    roll -= entry.weight;
                    if (roll < 0) {
                        return entry.make();
                    }
                }
                return editTable.at(-1)!.make();
            };

            // ── History model: what each history may undo and redo ───────
            const items: HistoryItem[] = [];
            const redoStacks = new Map<HistoryGroup, HistoryItem[]>();
            // Every change after the edits, and which history item made it
            // (its own undo or redo), or null for any other step.
            const changeLog: Array<{
                step: number;
                keys: string[];
                by: HistoryItem | null;
            }> = [];
            // Glyphs whose drawings an edit changed together (a contour,
            // node, shape or component change made in every drawing so they
            // stay compatible): `<glyph>/<layer>` keys, two or more per glyph.
            const structurallyEditedGlyphs = (item: HistoryItem) => {
                const counts = new Map<string, number>();
                for (const key of item.changed) {
                    const slash = key.indexOf('/');
                    if (slash <= 0 || key.includes(':')) continue;
                    const glyph = key.slice(0, slash);
                    counts.set(glyph, (counts.get(glyph) ?? 0) + 1);
                }
                return new Set(
                    [...counts].filter(([, n]) => n >= 2).map(([g]) => g)
                );
            };
            const drawingSetChangedGlyphs = (item: HistoryItem) => {
                const glyphs = new Set<string>();
                for (const key of item.changed) {
                    if (!key.startsWith('props:')) continue;
                    const beforeLayers = item.before[key]
                        ? Object.keys(
                              JSON.parse(item.before[key])?.layers ?? {}
                          )
                              .sort()
                              .join('\0')
                        : '';
                    const afterLayers = item.after[key]
                        ? Object.keys(JSON.parse(item.after[key])?.layers ?? {})
                              .sort()
                              .join('\0')
                        : '';
                    if (beforeLayers !== afterLayers) {
                        glyphs.add(key.slice('props:'.length));
                    }
                }
                return glyphs;
            };
            // Clean: since the edit, only its own undo and redo changed its
            // data. An edit that changed a glyph's drawings together is not
            // clean once another change touched a different drawing of that
            // glyph (a collaborator added or removed one), and symmetrically a
            // drawing-set edit is not clean once another change edited drawings
            // of that glyph: the editor then refuses its undo to keep drawings
            // compatible.
            const isClean = (item: HistoryItem) => {
                const structural = structurallyEditedGlyphs(item);
                const drawingSet = drawingSetChangedGlyphs(item);
                const touchesFeatureCode = item.changed.includes('features');
                return changeLog.every(
                    (change) =>
                        change.step <= item.step ||
                        change.by === item ||
                        (!change.keys.some((key) =>
                            item.changed.includes(key)
                        ) &&
                            !(
                                touchesFeatureCode &&
                                change.keys.includes('featureset')
                            ) &&
                            !change.keys.some(
                                (key) =>
                                    !item.changed.includes(key) &&
                                    !key.includes(':') &&
                                    key.includes('/') &&
                                    (structural.has(key.split('/')[0]) ||
                                        drawingSet.has(key.split('/')[0]))
                            ))
                );
            };
            // Kerning, groups and Unicode are font-wide: an undo in any
            // glyph can reach them. Feature code has its own history target.
            const historyGlyphOf = (edit: FuzzEdit): string | null =>
                edit.kind === 'feature'
                    ? '#feature'
                    : edit.kind === 'kern' ||
                        edit.kind === 'kern-delete' ||
                        edit.kind === 'kern-group' ||
                        edit.kind === 'unicode'
                      ? null
                      : (edit as { glyph: string }).glyph;
            /** Undo and redo from a glyph never target a surface of its own. */
            const undoableFromGlyphs = (item: HistoryItem) =>
                !item.historyGlyph?.startsWith('#');
            const reachableFrom = (item: HistoryItem, glyph: string) =>
                undoableFromGlyphs(item) &&
                (item.historyGlyph === glyph ||
                    item.historyGlyph === null ||
                    item.fontWide === true);
            // Undo in a glyph takes that glyph's latest edit, and an edit
            // that changed font-wide data only when the glyph has none.
            const undoTargetIn = (list: HistoryItem[], glyph: string) =>
                list.filter((item) => item.historyGlyph === glyph).at(-1) ??
                list
                    .filter(
                        (item) =>
                            item.historyGlyph === null || item.fontWide === true
                    )
                    .at(-1) ??
                null;
            // Redo follows one stack per surface (glyph and master; font-wide
            // edits belong to every surface): an undone edit stays redoable
            // until a newer edit of that history lands on the same surface.
            // Matches `historyItemTouchesCanvasDrawing` in `change-log.ts`:
            // multi-drawing edits of the same glyph (e.g. anchor rename or
            // structural edits initiated on M1 that also write M2) belong to
            // every drawing of that glyph they touched. Dedicated `#...`
            // surfaces (e.g. `#feature`) never match or clear canvas redo.
            const onSurface = (
                item: HistoryItem,
                glyph: string,
                station: FuzzStationId
            ) =>
                undoableFromGlyphs(item) &&
                ((item.historyGlyph === glyph &&
                    (item.glyphWide === true ||
                        item.master === station ||
                        item.changed.includes(`${glyph}/${station}`))) ||
                    item.historyGlyph === null ||
                    item.fontWide === true);
            const redoableFrom = (
                group: HistoryGroup,
                glyph: string,
                station: FuzzStationId
            ) =>
                (redoStacks.get(group) ?? [])
                    .filter(
                        (undone) =>
                            onSurface(undone, glyph, station) &&
                            !items.some(
                                (other) =>
                                    other.group === group &&
                                    other.step > (undone.undoneAt ?? -1) &&
                                    onSurface(other, glyph, station)
                            )
                    )
                    .sort((a, b) => (a.undoneAt ?? 0) - (b.undoneAt ?? 0));
            // ── Traffic: each step costs the minimum the rooms prove ─────
            // One update per changed room; the sender’s main window posts
            // each changed glyph once (or sends it on the socket it holds
            // live), every other main window fetches it once (or receives it
            // on its socket), and linked windows touch no room.
            const mainOf = (fuzzWindow: FuzzWindow) =>
                fuzzWindow.name === 'L1'
                    ? 'M'
                    : fuzzWindow.name === 'L2'
                      ? 'I'
                      : fuzzWindow.name;
            const trafficLabels = () =>
                new Map<Page, string>(
                    windows.map((fuzzWindow) => [
                        fuzzWindow.page,
                        fuzzWindow.name
                    ])
                );
            const knownGlyphNamesById = new Map<string, string>();
            const glyphNamesById = async () => {
                const live = new Map<string, string>(
                    await mainPage.evaluate(() => [
                        ...((window as any).changeBridge?._glyphNameById ??
                            new Map())
                    ])
                );
                for (const [id, name] of live) {
                    knownGlyphNamesById.set(id, name);
                }
                return new Map(knownGlyphNamesById);
            };
            let cachedMainRoomSession: {
                roomUrl: string;
                assetId: string;
            } | null = null;
            const readMainRoomMeta = async () => {
                const meta = await mainPage.evaluate(() => {
                    const w = window as any;
                    const s = w.cloudPlugin?._liveSession;
                    return {
                        glyphNameEntries: [
                            ...(w.changeBridge?._glyphNameById ?? new Map())
                        ] as Array<[string, string]>,
                        layoutIds: (w.patchSyncEngine?.layoutDocumentIds?.() ??
                            []) as string[],
                        roomUrl: (s?._roomUrl as string) || '',
                        assetId: (s?._options?.assetId as string) || ''
                    };
                });
                for (const [id, name] of meta.glyphNameEntries) {
                    knownGlyphNamesById.set(id, name);
                }
                if (meta.roomUrl && meta.assetId) {
                    cachedMainRoomSession = {
                        roomUrl: meta.roomUrl,
                        assetId: meta.assetId
                    };
                }
                return {
                    names: new Map(knownGlyphNamesById),
                    layoutIds: meta.layoutIds
                };
            };
            let settledTrafficBaseline: {
                rooms: Record<string, RoomCounters>;
                mark: number[][];
                signature: string;
                liveByWindow: Record<string, string[]> | null;
            } | null = null;
            // FG-6: shared helper to map intercepted `roomTraffic` URLs since
            // `sinceCounts` to shard document IDs in `roomDocSet`. Returns
            // `allUrlsMapped: false` whenever any URL cannot be mapped cleanly
            // (e.g. `/pack`), so callers fall back to polling all rooms.
            const extractTouchedRoomDocs = (
                sinceCounts: Array<{
                    requests: number;
                    sockets: number;
                    frames: number;
                }>,
                roomDocSet: Set<string>
            ): { touchedDocIds: Set<string>; allUrlsMapped: boolean } => {
                const touchedDocIds = new Set<string>();
                let allUrlsMapped = true;
                const recordTouchedUrl = (rawUrl: string | undefined) => {
                    if (!rawUrl) {
                        allUrlsMapped = false;
                        return;
                    }
                    try {
                        const pathname = new URL(rawUrl).pathname;
                        const match = pathname.match(
                            /\/shards\/(.+?)(?:\/(?:live|state|status))?\/?$/
                        );
                        if (match) {
                            const docId = decodeURIComponent(match[1]).replace(
                                /\//g,
                                ':'
                            );
                            if (roomDocSet.has(docId)) {
                                touchedDocIds.add(docId);
                                return;
                            }
                        }
                    } catch {
                        // Unparseable URL -> fall back to full roomDocs.
                    }
                    allUrlsMapped = false;
                };
                for (let idx = 0; idx < roomTraffic.length; idx += 1) {
                    const traffic = roomTraffic[idx];
                    const start = sinceCounts[idx];
                    for (
                        let i = start?.requests ?? 0;
                        i < traffic.requests.length;
                        i += 1
                    ) {
                        recordTouchedUrl(traffic.requests[i]?.url);
                    }
                    for (
                        let i = start?.sockets ?? 0;
                        i < traffic.sockets.length;
                        i += 1
                    ) {
                        recordTouchedUrl(traffic.sockets[i]?.url);
                    }
                    for (
                        let i = start?.frames ?? 0;
                        i < traffic.frames.length;
                        i += 1
                    ) {
                        recordTouchedUrl(traffic.frames[i]?.url);
                    }
                }
                return { touchedDocIds, allUrlsMapped };
            };
            const beginTrafficMeasure = async (options?: {
                paintGlyphNames?: string[];
                openTarget?: {
                    page: Page;
                    glyphName: string;
                    stationId: FuzzStationId;
                };
            }) => {
                const tIdle = performance.now();
                const baseline = settledTrafficBaseline;
                settledTrafficBaseline = null;
                const beforePrepSig = baseline
                    ? roomTrafficQuietSignature(roomTraffic)
                    : null;
                const prepCountsBefore = roomTraffic.map((traffic) => ({
                    requests: traffic.requests.length,
                    sockets: traffic.sockets.length,
                    frames: traffic.frames.length
                }));
                const paintGlyphNames = options?.paintGlyphNames ?? null;
                const openTarget = options?.openTarget ?? null;
                const openTargetWght = openTarget
                    ? FUZZ_STATIONS.find(
                          (station) => station.id === openTarget.stationId
                      )!.wght
                    : null;
                const prepOneWindow = async (fuzzWindow: FuzzWindow) => {
                    // Fast path: optionally open the target glyph on this
                    // window FIRST (strictly before pending commits, live
                    // document settle, and traffic baseline capture),
                    // optionally prime overview tiles (local Rust worker
                    // only, zero room traffic), wait for pending commits,
                    // check idle + settle live documents + collect live
                    // glyph names, unsettled work, and (on M) glyph-id &
                    // layout-id maps in a single Playwright IPC round-trip.
                    const isMain = fuzzWindow.page === mainPage;
                    const openForThisWindow =
                        openTarget &&
                        fuzzWindow.page === openTarget.page &&
                        openTargetWght !== null
                            ? {
                                  text: FUZZ_TEXT,
                                  name: openTarget.glyphName,
                                  location: openTargetWght,
                                  targetStationId: openTarget.stationId
                              }
                            : null;
                    const first = await runFuzzWindowPrep(fuzzWindow.page, {
                        openRequest: openForThisWindow,
                        paintNames: paintGlyphNames,
                        collectTrafficState: true,
                        includeMeta: isMain
                    });
                    let didFallbackOpen = false;
                    if (
                        openForThisWindow &&
                        first.openedSelected !==
                            openForThisWindow.targetStationId
                    ) {
                        await openFuzzGlyph(
                            fuzzWindow.page,
                            openForThisWindow.name,
                            openForThisWindow.targetStationId
                        );
                        didFallbackOpen = true;
                    }
                    let liveGlyphs = first.liveGlyphs;
                    let unsettledWork = first.unsettledWork;
                    let glyphNameEntries = first.glyphNameEntries;
                    let layoutIds = first.layoutIds;
                    if (first.roomSession) {
                        cachedMainRoomSession = first.roomSession;
                    }
                    if (!first.isIdle || didFallbackOpen) {
                        await waitForCloudLiveIdle(fuzzWindow.page).catch(
                            async (error) => {
                                if (PROFILE) {
                                    const walDump = await fuzzWindow.page
                                        .evaluate(() => {
                                            const s = (window as any)
                                                .cloudPlugin?._liveSession;
                                            const wal = s?._wal;
                                            const records = (
                                                wal?.recordsFor?.() ?? []
                                            ).map((r: any) => ({
                                                doc: r.documentId,
                                                tx: r.clientTransactionId,
                                                state: r.state,
                                                staged:
                                                    wal?._heldStaged?.has?.(
                                                        `${r.assetId}\0${r.documentId}\0${r.clientTransactionId}`
                                                    ) ??
                                                    wal?._heldStaged?.size ??
                                                    null,
                                                attempts: r.attempts,
                                                lastError: r.lastError ?? null,
                                                dependsOn: r.dependsOn ?? null
                                            }));
                                            const outboxes = Array.from(
                                                (s?._transportStates?.entries?.() ??
                                                    []) as Array<[string, any]>
                                            )
                                                .map(([doc, st]) => {
                                                    const box =
                                                        st?.kind === 'http'
                                                            ? st.outbox
                                                            : st?.pendingOutbox;
                                                    return box
                                                        ? [doc, box]
                                                        : null;
                                                })
                                                .filter(Boolean)
                                                .map(([doc, box]: any) => ({
                                                    doc,
                                                    len: box.packets.length,
                                                    sending:
                                                        box.phase?.kind ===
                                                        'sending',
                                                    halted:
                                                        box.phase?.kind ===
                                                        'halted',
                                                    written0:
                                                        box.packets[0]
                                                            ?.written ?? null,
                                                    tx0:
                                                        box.packets[0]
                                                            ?.clientTransactionId ??
                                                        null
                                                }));
                                            return {
                                                heldSize:
                                                    wal?._heldStaged?.size ??
                                                    null,
                                                records,
                                                outboxes
                                            };
                                        })
                                        .catch(() => null);
                                    console.log(
                                        `[fuzz-profile] waitForCloudLiveIdle failed on ${fuzzWindow.name}: ${error instanceof Error ? error.message.split('\n')[0] : String(error)}\n  walDump=${JSON.stringify(walDump)}`
                                    );
                                }
                            }
                        );
                    }
                    if (
                        !first.isIdle ||
                        didFallbackOpen ||
                        (first.unsettledLive && first.unsettledLive.length > 0)
                    ) {
                        // A glyph opened for this step connects its live socket,
                        // and asks for the room’s status once connected. A room
                        // that joins or reconnects late also loads its state.
                        // None of it is the step’s traffic, so wait until every
                        // room the window wants has a synced socket, and read
                        // post-settle live glyphs/meta in the same evaluate.
                        let postSettle: WindowCollabWorkAndMeta | null = null;
                        await expect
                            .poll(
                                async () => {
                                    const res =
                                        await settleLiveAndReadWindowCollabWorkAndMeta(
                                            fuzzWindow.page,
                                            {
                                                includeLive: true,
                                                wantMainMeta: isMain,
                                                settleLiveFirst: true
                                            }
                                        );
                                    if (res.meta) {
                                        postSettle = res.meta;
                                    }
                                    return res.unsettledLive;
                                },
                                {
                                    timeout: 30000,
                                    intervals: [20, 40, 80, 150, 250],
                                    message: `${fuzzWindow.name}: live sockets connected`
                                }
                            )
                            .toEqual([]);
                        const settledMeta =
                            postSettle ??
                            (await readWindowCollabWorkAndMeta(
                                fuzzWindow.page,
                                {
                                    includeLive: true,
                                    wantMainMeta: isMain
                                }
                            ));
                        liveGlyphs = settledMeta.liveGlyphs;
                        unsettledWork = settledMeta.unsettledWork;
                        if (isMain) {
                            glyphNameEntries = settledMeta.glyphNameEntries;
                            layoutIds = settledMeta.layoutIds;
                        }
                    }
                    return {
                        name: fuzzWindow.name,
                        liveGlyphs,
                        unsettledWork,
                        glyphNameEntries,
                        layoutIds
                    };
                };
                // FG-6: when `openTarget` is a linked window (L1/L2), its
                // `notifyActiveEditorGlyphRoom()` relays the active glyph to
                // `mainOf(openTarget)` over BroadcastChannel. Prep the linked
                // window (and unrelated windows) first, then settle its main
                // window so the relayed glyph WS opens before `beforeReadSig`
                // instead of tripping `settledRoomTrafficStart`'s 500ms fallback.
                const openTargetWindow = openTarget
                    ? windows.find((w) => w.page === openTarget.page)
                    : undefined;
                const linkedOpenMainName =
                    openTargetWindow &&
                    (openTargetWindow.name === 'L1' ||
                        openTargetWindow.name === 'L2')
                        ? mainOf(openTargetWindow)
                        : null;
                let windowSnapshots: Array<
                    Awaited<ReturnType<typeof prepOneWindow>>
                >;
                // FG-6: when `settledTrafficBaseline` is valid and zero room
                // traffic arrived since the previous step's verified-idle
                // checkAll + 1000ms quiet window, only prep `openTargetWindow`
                // (plus `mainOf(openTargetWindow)` when `openTarget` is L1/L2)
                // and reuse cached per-window `liveGlyphs` + `lastConvergedMainRoomMeta`
                // for the untouched windows. Falls back to prepping the
                // remaining windows if any prepped window reports unsettled work.
                const canUseTargetedPrep =
                    !!baseline &&
                    baseline.liveByWindow !== null &&
                    beforePrepSig === baseline.signature &&
                    !!openTargetWindow &&
                    !!lastConvergedMainRoomMeta;
                if (canUseTargetedPrep && openTargetWindow) {
                    const targetIndex = windows.indexOf(openTargetWindow);
                    const deferredIndex = linkedOpenMainName
                        ? windows.findIndex(
                              (w) => w.name === linkedOpenMainName
                          )
                        : -1;
                    const results = new Array<
                        Awaited<ReturnType<typeof prepOneWindow>>
                    >(windows.length);
                    const preppedIndices = new Set<number>();
                    if (targetIndex >= 0) {
                        results[targetIndex] = await prepOneWindow(
                            windows[targetIndex]
                        );
                        preppedIndices.add(targetIndex);
                        if (
                            deferredIndex >= 0 &&
                            deferredIndex !== targetIndex
                        ) {
                            results[deferredIndex] = await prepOneWindow(
                                windows[deferredIndex]
                            );
                            preppedIndices.add(deferredIndex);
                        }
                    }
                    const preppedHasUnsettled = [...preppedIndices].some(
                        (idx) => results[idx].unsettledWork.length > 0
                    );
                    if (preppedHasUnsettled) {
                        await Promise.all(
                            windows.map(async (w, idx) => {
                                if (!preppedIndices.has(idx)) {
                                    results[idx] = await prepOneWindow(w);
                                }
                            })
                        );
                    } else {
                        for (let idx = 0; idx < windows.length; idx += 1) {
                            if (preppedIndices.has(idx)) {
                                continue;
                            }
                            const w = windows[idx];
                            const isMain = w.page === mainPage;
                            results[idx] = {
                                name: w.name,
                                liveGlyphs:
                                    baseline.liveByWindow![w.name] ?? [],
                                unsettledWork: [],
                                glyphNameEntries: isMain
                                    ? lastConvergedMainRoomMeta!
                                          .glyphNameEntries
                                    : null,
                                layoutIds: isMain
                                    ? lastConvergedMainRoomMeta!.layoutIds
                                    : null
                            };
                        }
                    }
                    windowSnapshots = results;
                } else if (linkedOpenMainName && openTargetWindow) {
                    const childIndex = windows.indexOf(openTargetWindow);
                    const deferredIndex = windows.findIndex(
                        (w) => w.name === linkedOpenMainName
                    );
                    if (childIndex >= 0 && deferredIndex >= 0) {
                        // FG-6: per-pair chain `openTarget -> mainOf(openTarget)`
                        // runs concurrently with the 3 independent windows so
                        // `M`/`I` never waits behind unrelated window settles.
                        const results = new Array<
                            Awaited<ReturnType<typeof prepOneWindow>>
                        >(windows.length);
                        const tasks: Array<Promise<void>> = [
                            prepOneWindow(windows[childIndex]).then(
                                async (childSnap) => {
                                    results[childIndex] = childSnap;
                                    results[deferredIndex] =
                                        await prepOneWindow(
                                            windows[deferredIndex]
                                        );
                                }
                            )
                        ];
                        for (let idx = 0; idx < windows.length; idx += 1) {
                            if (idx === childIndex || idx === deferredIndex) {
                                continue;
                            }
                            tasks.push(
                                prepOneWindow(windows[idx]).then((snap) => {
                                    results[idx] = snap;
                                })
                            );
                        }
                        await Promise.all(tasks);
                        windowSnapshots = results;
                    } else {
                        windowSnapshots = await Promise.all(
                            windows.map(prepOneWindow)
                        );
                    }
                } else {
                    windowSnapshots = await Promise.all(
                        windows.map(prepOneWindow)
                    );
                }
                if (activeProfile) {
                    activeProfile.beginIdleMs = Math.round(
                        performance.now() - tIdle
                    );
                }
                const mainSnap = windowSnapshots[0];
                let names: Map<string, string>;
                if (mainSnap.glyphNameEntries) {
                    for (const [id, name] of mainSnap.glyphNameEntries) {
                        knownGlyphNamesById.set(id, name);
                    }
                    names = new Map(knownGlyphNamesById);
                } else {
                    names = await glyphNamesById();
                }
                const roomDocs = mainSnap.layoutIds
                    ? [
                          'font-core',
                          'font-deps',
                          ...mainSnap.layoutIds,
                          ...[...names.keys()].map((id) => `glyph:${id}`)
                      ]
                    : await fontRoomDocumentIds(mainPage, [...names.keys()]);
                const live: Record<string, string[]> = Object.fromEntries(
                    windowSnapshots
                        .filter((snap) => ['M', 'O2', 'I'].includes(snap.name))
                        .map((snap) => [snap.name, snap.liveGlyphs] as const)
                );
                const anyUnsettledWork = windowSnapshots.some(
                    (snap) => snap.unsettledWork.length > 0
                );
                // Reuse the settled room baseline from the end of the previous
                // step whenever zero traffic moved and no collab work is
                // pending. If traffic was quiet before `runFuzzWindowPrep` and
                // prep only performed read-only socket opens/syncs (no write
                // HTTP requests), verify with a single bracketed room-counter
                // read that zero `updatesApplied` landed instead of sleeping
                // 500ms + reading twice; otherwise wait for a full quiet window.
                const tSettle = performance.now();
                let rooms: Record<string, RoomCounters>;
                let mark: number[][];
                let baselineHit = false;
                const allDocsInBaseline =
                    !!baseline &&
                    roomDocs.every((docId) => docId in baseline.rooms);
                if (
                    baseline &&
                    !anyUnsettledWork &&
                    allDocsInBaseline &&
                    roomTrafficQuietSignature(roomTraffic) ===
                        baseline.signature
                ) {
                    rooms = baseline.rooms;
                    mark = baseline.mark;
                    baselineHit = true;
                } else if (
                    baseline &&
                    !anyUnsettledWork &&
                    allDocsInBaseline &&
                    beforePrepSig === baseline.signature &&
                    roomTraffic.every((traffic, idx) => {
                        const start = prepCountsBefore[idx];
                        for (
                            let i = start?.requests ?? 0;
                            i < traffic.requests.length;
                            i += 1
                        ) {
                            const method = traffic.requests[i]?.method;
                            if (
                                method &&
                                method !== 'GET' &&
                                method !== 'HEAD'
                            ) {
                                return false;
                            }
                        }
                        for (
                            let i = start?.frames ?? 0;
                            i < traffic.frames.length;
                            i += 1
                        ) {
                            const frame = traffic.frames[i];
                            if (frame?.direction === 'sent' && frame.binary) {
                                return false;
                            }
                        }
                        return true;
                    })
                ) {
                    // FG-5/FG-6: extract only the 1–2 shard rooms touched by
                    // read-only prep traffic (socket opens/syncs/GETs) so we
                    // verify their `updatesApplied` against `baseline.rooms`
                    // without polling `/status` across all 30+ untouched rooms.
                    // Fall back to full `roomDocs` if any prep URL cannot be
                    // mapped cleanly.
                    const roomDocSet = new Set(roomDocs);
                    const { touchedDocIds, allUrlsMapped: allPrepUrlsMapped } =
                        extractTouchedRoomDocs(prepCountsBefore, roomDocSet);
                    const docsToVerify =
                        allPrepUrlsMapped && touchedDocIds.size > 0
                            ? [...touchedDocIds]
                            : roomDocs;
                    const beforeReadSig =
                        roomTrafficQuietSignature(roomTraffic);
                    const verifiedRooms = await readRoomCounters(
                        mainPage,
                        docsToVerify,
                        cachedMainRoomSession
                    );
                    const afterReadSig = roomTrafficQuietSignature(roomTraffic);
                    const updatesUnchanged = docsToVerify.every(
                        (docId) =>
                            verifiedRooms[docId]?.updatesApplied ===
                            baseline.rooms[docId]?.updatesApplied
                    );
                    if (afterReadSig === beforeReadSig && updatesUnchanged) {
                        rooms =
                            docsToVerify === roomDocs
                                ? verifiedRooms
                                : { ...baseline.rooms, ...verifiedRooms };
                        mark = markCloudRoomTraffic(...roomTraffic);
                        baselineHit = true;
                    } else {
                        ({ rooms, mark } = await settledRoomTrafficStart(
                            mainPage,
                            roomDocs,
                            roomTraffic,
                            { quietMs: 500, session: cachedMainRoomSession }
                        ));
                    }
                } else {
                    ({ rooms, mark } = await settledRoomTrafficStart(
                        mainPage,
                        roomDocs,
                        roomTraffic,
                        { quietMs: 500, session: cachedMainRoomSession }
                    ));
                }
                if (activeProfile) {
                    activeProfile.beginSettleMs = Math.round(
                        performance.now() - tSettle
                    );
                    activeProfile.baselineHit = baselineHit;
                }
                return {
                    names,
                    roomDocs,
                    live,
                    rooms,
                    mark,
                    startedAt: Date.now()
                };
            };
            const expectMinimalStepTraffic = async (
                label: string,
                sender: FuzzWindow,
                measured: Awaited<ReturnType<typeof beginTrafficMeasure>>,
                options?: { fullSweep?: boolean }
            ) => {
                // A room closes a socket whose token expired, and the window
                // reconnects and syncs again: a long run outlives its room
                // tokens. That traffic is not the edit's.
                if (lastTokenExpiryAt >= measured.startedAt - 60000) {
                    record(
                        `${label}: traffic not checked, a room token expired during or just before the step and its window reconnected`
                    );
                    return;
                }
                const uploader = mainOf(sender);
                const uploaderWindow = windows.find(
                    (candidate) => candidate.name === uploader
                );
                const readSenderPending = async (): Promise<number> => {
                    if (!uploaderWindow) {
                        return 0;
                    }
                    return uploaderWindow.page.evaluate(() => {
                        const plugin = (window as any).cloudPlugin;
                        const assetId = plugin?.activeAssetId;
                        return assetId
                            ? (plugin.getAssetPendingSyncCount?.(assetId) ?? 0)
                            : 0;
                    });
                };
                // Late catch-ups or retries would land in this 1000ms post-
                // convergence window; checkAll already elapsed part of it.
                // Overlap `readSenderPending()` with `remainingWaitMs` so the
                // sender pending-sync CDP round-trip does not add serially
                // after the sleep; if any traffic lands during the sleep, we
                // re-read after the sleep.
                const tSleep = performance.now();
                const preSleepTrafficSig =
                    roomTrafficQuietSignature(roomTraffic);
                const remainingWaitMs = Math.max(
                    0,
                    1000 - (Date.now() - lastConvergedAt)
                );
                let overlappedPending: number | null = null;
                if (remainingWaitMs > 0) {
                    const [pendingResult] = await Promise.all([
                        readSenderPending(),
                        new Promise<void>((resolve) =>
                            setTimeout(resolve, remainingWaitMs)
                        )
                    ]);
                    if (
                        roomTrafficQuietSignature(roomTraffic) ===
                        preSleepTrafficSig
                    ) {
                        overlappedPending = pendingResult;
                    }
                }
                if (activeProfile) {
                    activeProfile.expectTrafficSleepMs = Math.round(
                        performance.now() - tSleep
                    );
                }
                if (lastTokenExpiryAt >= measured.startedAt - 60000) {
                    record(
                        `${label}: traffic not checked, a room token expired during or just before the step and its window reconnected`
                    );
                    return;
                }
                // Query every glyph room known before or after the step: added
                // glyphs have a new room, and deleted glyphs keep their room
                // until whole-font purge (their delete/undo update lands there).
                // Reuse M's room meta captured at convergence whenever zero
                // room traffic arrived after convergence. Run any needed
                // `readMainRoomMeta()` in parallel with the sender pending-sync
                // check to avoid serial CDP round-trips.
                const reuseConvergedMeta =
                    !!lastConvergedMainRoomMeta &&
                    roomTrafficQuietSignature(roomTraffic) ===
                        lastConvergedTrafficSig;
                let namesAfter: Map<string, string>;
                let layoutIdsAfter: string[];
                let senderPending = 0;
                const deferPendingToRoomRead =
                    reuseConvergedMeta &&
                    !!lastConvergedMainRoomMeta &&
                    overlappedPending === null;
                if (reuseConvergedMeta && lastConvergedMainRoomMeta) {
                    for (const [
                        id,
                        name
                    ] of lastConvergedMainRoomMeta.glyphNameEntries) {
                        knownGlyphNamesById.set(id, name);
                    }
                    if (
                        lastConvergedMainRoomMeta.roomUrl &&
                        lastConvergedMainRoomMeta.assetId
                    ) {
                        cachedMainRoomSession = {
                            roomUrl: lastConvergedMainRoomMeta.roomUrl,
                            assetId: lastConvergedMainRoomMeta.assetId
                        };
                    }
                    namesAfter = new Map(knownGlyphNamesById);
                    layoutIdsAfter = lastConvergedMainRoomMeta.layoutIds;
                    senderPending = overlappedPending ?? 0;
                } else {
                    const [metaAfter, pendingCount] = await Promise.all([
                        readMainRoomMeta(),
                        overlappedPending !== null
                            ? Promise.resolve(overlappedPending)
                            : readSenderPending()
                    ]);
                    namesAfter = metaAfter.names;
                    layoutIdsAfter = metaAfter.layoutIds;
                    senderPending = pendingCount;
                }
                for (const [id, name] of namesAfter) {
                    if (!measured.names.has(id)) {
                        measured.names.set(id, name);
                    }
                }
                // Wait for the sender's main window to finish draining any
                // asynchronous follow-up WAL writes (such as font-deps patched
                // by a CommittedChangeListener) before checking room counters.
                if (
                    uploaderWindow &&
                    !deferPendingToRoomRead &&
                    senderPending > 0
                ) {
                    await waitForCloudLiveIdle(uploaderWindow.page);
                }
                const roomDocsAfter = [
                    'font-core',
                    'font-deps',
                    ...layoutIdsAfter,
                    ...[...measured.names.keys()].map((id) => `glyph:${id}`)
                ];
                const named = (id: string) =>
                    id.startsWith('glyph:')
                        ? `glyph/${measured.names.get(id.slice(6)) ?? id}`
                        : id;
                let beforeReadSig = roomTrafficQuietSignature(roomTraffic);
                // FG-6: poll `/status` only for infrastructure rooms, newly
                // added glyph rooms, and rooms touched by browser traffic since
                // `measured.mark` (falling back to full `roomDocsAfter` on any
                // unmapped URL or periodic full-sweep step). Zero assertion
                // weakening because `roomTraffic` intercepts 100% of browser
                // HTTP/WS traffic across all 5 contexts.
                const roomDocAfterSet = new Set(roomDocsAfter);
                const stepSinceCounts = measured.mark.map(
                    ([frames, requests, sockets]) => ({
                        frames,
                        requests,
                        sockets
                    })
                );
                const { touchedDocIds, allUrlsMapped } = extractTouchedRoomDocs(
                    stepSinceCounts,
                    roomDocAfterSet
                );
                const scopedDocs =
                    options?.fullSweep === true || !allUrlsMapped
                        ? roomDocsAfter
                        : [
                              ...new Set([
                                  'font-core',
                                  ...touchedDocIds,
                                  ...roomDocsAfter.filter(
                                      (docId) => !(docId in measured.rooms)
                                  )
                              ])
                          ];
                const tFetch = performance.now();
                let polledRooms: Record<string, RoomCounters>;
                if (deferPendingToRoomRead) {
                    // FG-6: when `remainingWaitMs === 0`, overlap the sender
                    // pending-sync CDP check with Node's `readRoomCounters`
                    // fetch instead of running them serially. If any pending
                    // write is detected, drain and re-read counters (FH-47).
                    const [pendingCount, initialPolled] = await Promise.all([
                        readSenderPending(),
                        readRoomCounters(
                            mainPage,
                            scopedDocs,
                            cachedMainRoomSession
                        )
                    ]);
                    senderPending = pendingCount;
                    if (uploaderWindow && senderPending > 0) {
                        await waitForCloudLiveIdle(uploaderWindow.page);
                        beforeReadSig = roomTrafficQuietSignature(roomTraffic);
                        polledRooms = await readRoomCounters(
                            mainPage,
                            scopedDocs,
                            cachedMainRoomSession
                        );
                    } else {
                        polledRooms = initialPolled;
                    }
                } else {
                    polledRooms = await readRoomCounters(
                        mainPage,
                        scopedDocs,
                        cachedMainRoomSession
                    );
                }
                const afterRooms =
                    scopedDocs === roomDocsAfter
                        ? polledRooms
                        : { ...measured.rooms, ...polledRooms };
                if (activeProfile) {
                    activeProfile.expectTrafficFetchMs = Math.round(
                        performance.now() - tFetch
                    );
                }
                const roomDelta = diffRoomCounters(measured.rooms, afterRooms);
                const rooms = Object.fromEntries(
                    Object.entries(roomDelta).map(([id, delta]) => [
                        named(id),
                        delta
                    ])
                );
                const downloaders = ['M', 'O2', 'I']
                    .filter((name) => name !== uploader)
                    .map((name) => ({
                        name,
                        live: measured.live[name]
                    }));
                // Snapshot traffic AFTER readRoomCounters (avoiding inverted-
                // order TOCTOU), and allow a brief bounded wait for in-flight
                // socket fan-out frames (e.g. font-deps) that landed on the
                // server just before readRoomCounters returned.
                let traffic = summarizeRoomTraffic(
                    roomTraffic,
                    measured.mark,
                    trafficLabels(),
                    measured.names
                );
                const changedRoomNames = Object.entries(rooms)
                    .filter(([, delta]) => delta > 0)
                    .map(([room]) => room);
                if (changedRoomNames.length) {
                    const fanoutDeadline = Date.now() + 2000;
                    while (Date.now() < fanoutDeadline) {
                        const missingSocketFrame = downloaders.some(
                            (downloader) =>
                                changedRoomNames.some((room) => {
                                    const isSocketRoom =
                                        !room.startsWith('glyph/') ||
                                        downloader.live.includes(
                                            room.slice('glyph/'.length)
                                        );
                                    if (!isSocketRoom) {
                                        return false;
                                    }
                                    const got =
                                        traffic.frames[downloader.name]?.[
                                            `${room} received`
                                        ] ?? 0;
                                    return got < 1;
                                })
                        );
                        if (!missingSocketFrame) {
                            break;
                        }
                        await new Promise<void>((resolve) =>
                            setTimeout(resolve, 50)
                        );
                        traffic = summarizeRoomTraffic(
                            roomTraffic,
                            measured.mark,
                            trafficLabels(),
                            measured.names
                        );
                    }
                }
                const afterMark = markCloudRoomTraffic(...roomTraffic);
                const afterReadSig = roomTrafficQuietSignature(roomTraffic);
                if (lastTokenExpiryAt >= measured.startedAt - 60000) {
                    record(
                        `${label}: traffic not checked, a room token expired during or just before the step and its window reconnected`
                    );
                    return;
                }
                try {
                    expectMinimalRoomTraffic({
                        label,
                        traffic,
                        rooms,
                        uploader: {
                            name: uploader,
                            live: measured.live[uploader]
                        },
                        downloaders,
                        quiet: ['L1', 'L2']
                    });
                } catch (error) {
                    console.log(
                        `[fuzz] traffic ${label} ${JSON.stringify({
                            live: measured.live,
                            detail: traffic.detail,
                            frames: traffic.frames,
                            rooms
                        })}`
                    );
                    throw error;
                }
                if (afterReadSig === beforeReadSig) {
                    const noSocketsOpened = roomTraffic.every(
                        (t, idx) =>
                            t.sockets.length === (measured.mark[idx]?.[2] ?? 0)
                    );
                    const namesUnchanged =
                        namesAfter.size === measured.names.size &&
                        [...namesAfter].every(
                            ([id, name]) => measured.names.get(id) === name
                        );
                    settledTrafficBaseline = {
                        rooms: afterRooms,
                        mark: afterMark,
                        signature: afterReadSig,
                        liveByWindow:
                            noSocketsOpened && namesUnchanged
                                ? measured.live
                                : null
                    };
                }
            };

            const runStep = async (step: number) => {
                const window = pick(windows);
                const group = window.group;
                const roll = random();
                const own = items.filter(
                    (item) =>
                        item.group === group &&
                        !item.undone &&
                        undoableFromGlyphs(item)
                );
                const ownFeature = items.filter(
                    (item) =>
                        item.group === group &&
                        !item.undone &&
                        item.historyGlyph === '#feature'
                );
                // Undone edits redoable from their own surface (FH-30:
                // `#feature` is isolated from canvas surfaces).
                const redoable = (redoStacks.get(group) ?? []).filter(
                    (undone) =>
                        undoableFromGlyphs(undone) &&
                        redoableFrom(
                            group,
                            undone.historyGlyph ?? 'a',
                            undone.master
                        ).includes(undone)
                );
                const redoableFeature = (redoStacks.get(group) ?? []).filter(
                    (undone) =>
                        undone.historyGlyph === '#feature' &&
                        !items.some(
                            (other) =>
                                other.group === group &&
                                other.historyGlyph === '#feature' &&
                                other.step > (undone.undoneAt ?? -1)
                        )
                );
                let edit: FuzzEdit;
                let target: HistoryItem | null = null;
                let crossUser = false;
                if (roll < 0.2 && (own.length || ownFeature.length)) {
                    if (ownFeature.length && (!own.length || random() < 0.2)) {
                        target = ownFeature.at(-1)!;
                        edit = {
                            kind: 'undo',
                            glyph: 'a',
                            master: target.master,
                            historyTargetKey: 'feature:ss01:1'
                        };
                    } else {
                        // Undo this history’s latest edit on a glyph, or its
                        // latest font-wide edit, whichever came last.
                        const picked = pick(own);
                        const glyph = picked.historyGlyph ?? 'a';
                        target = undoTargetIn(own, glyph)!;
                        edit = { kind: 'undo', glyph, master: target.master };
                    }
                } else if (
                    roll < 0.28 &&
                    (redoable.length || redoableFeature.length)
                ) {
                    if (
                        redoableFeature.length &&
                        (!redoable.length || random() < 0.25)
                    ) {
                        target = redoableFeature.reduce((latest, item) =>
                            (item.undoneAt ?? 0) > (latest.undoneAt ?? 0)
                                ? item
                                : latest
                        );
                        edit = {
                            kind: 'redo',
                            glyph: 'a',
                            master: target.master,
                            historyTargetKey: 'feature:ss01:1'
                        };
                    } else {
                        target = redoable.reduce((latest, item) =>
                            (item.undoneAt ?? 0) > (latest.undoneAt ?? 0)
                                ? item
                                : latest
                        );
                        edit = {
                            kind: 'redo',
                            glyph: target.historyGlyph ?? 'a',
                            master: target.master
                        };
                    }
                } else if (roll < 0.36) {
                    // Undo on a glyph whose history this window does not own:
                    // the collaborators’ edits there must stay.
                    const others = items.filter(
                        (item) =>
                            item.group !== group &&
                            !item.undone &&
                            item.historyGlyph !== null &&
                            undoableFromGlyphs(item) &&
                            !own.some((mine) =>
                                reachableFrom(mine, item.historyGlyph!)
                            )
                    );
                    if (others.length) {
                        const item = pick(others);
                        crossUser = true;
                        edit = {
                            kind: pick(['undo', 'redo'] as const),
                            glyph: item.historyGlyph!,
                            master: item.master
                        };
                        if (
                            edit.kind === 'redo' &&
                            redoableFrom(group, item.historyGlyph!, item.master)
                                .length
                        ) {
                            edit = { ...edit, kind: 'undo' };
                        }
                    } else {
                        edit = randomEdit();
                    }
                } else {
                    edit = randomEdit();
                }
                const description = `${window.name} ${describeFuzzEdit(edit)}${crossUser ? ' (not this history’s edit)' : ''}`;
                record(`step ${step}: ${description}`);

                const before = flatten(snapshot);
                const snapshotBefore = snapshot;
                const digestBefore = binaryDigest;
                const prof: StepProfile | null = PROFILE
                    ? {
                          step,
                          paintMs: 0,
                          openMs: 0,
                          beginTrafficMs: 0,
                          beginIdleMs: 0,
                          beginSettleMs: 0,
                          baselineHit: false,
                          applyMs: 0,
                          checkAllMs: 0,
                          convergeMs: 0,
                          convergePolls: 0,
                          compositesMaxMs: 0,
                          waitCompileMaxMs: 0,
                          outlinesMaxMs: 0,
                          outlinesPolls: 0,
                          binaryMs: 0,
                          peerBinaryFallbacks: 0,
                          tilesMaxMs: 0,
                          tilesPolls: 0,
                          expectTrafficMs: 0,
                          expectTrafficSleepMs: 0,
                          expectTrafficFetchMs: 0,
                          confirmMs: 0,
                          totalMs: 0
                      }
                    : null;
                activeProfile = prof;
                const tStep = performance.now();
                // Open the glyph and prime overview tiles inside
                // `beginTrafficMeasure`’s parallel 5-window evaluate: the
                // target window opens its glyph strictly before pending
                // commits, live-socket settle, and room traffic baseline
                // capture, while the other 4 windows prime tiles & settle in
                // parallel (saving 1 serial CDP round-trip per step).
                const tBegin = performance.now();
                const measured = await beginTrafficMeasure({
                    paintGlyphNames: FUZZ_GLYPHS,
                    openTarget: {
                        page: window.page,
                        glyphName: fuzzEditOpenGlyph(edit),
                        stationId: edit.master
                    }
                });
                if (prof)
                    prof.beginTrafficMs = Math.round(
                        performance.now() - tBegin
                    );
                const tApply = performance.now();
                const isUndoOrRedo =
                    edit.kind === 'undo' || edit.kind === 'redo';
                const appliedHistoryMeta = await applyFuzzEdit(
                    window.page,
                    edit,
                    {
                        skipOpen: true,
                        readPostCommitHash: true
                    }
                );
                if (prof) prof.applyMs = Math.round(performance.now() - tApply);
                const tCheck = performance.now();
                const senderExpectedHash =
                    appliedHistoryMeta.postCommitHash &&
                    appliedHistoryMeta.postCommitHash !== lastConvergedMainHash
                        ? appliedHistoryMeta.postCommitHash
                        : null;
                snapshot = await checkAll(`step ${step} (${description})`, {
                    expectChange: !isUndoOrRedo,
                    expectedHash: senderExpectedHash
                });
                if (prof)
                    prof.checkAllMs = Math.round(performance.now() - tCheck);
                // Run pure snapshot/digest checks before `expectMinimalStepTraffic`
                // so their CPU time overlaps the remaining 1000ms post-convergence
                // quiet window instead of adding on top of it.
                const tConfirm = performance.now();
                if (digestBefore && binaryDigest) {
                    expect(
                        confirmEditChanged(
                            edit,
                            digestBefore,
                            binaryDigest,
                            snapshotBefore,
                            snapshot
                        ),
                        `step ${step} (${description}): the edit in the compiled font`
                    ).toBeNull();
                }
                const after = flatten(snapshot);
                const changed = changedKeys(before, after);
                if (prof) {
                    prof.confirmMs = Math.round(performance.now() - tConfirm);
                }
                const tExpTraffic = performance.now();
                await expectMinimalStepTraffic(
                    `step ${step} (${description})`,
                    window,
                    measured,
                    { fullSweep: step % 50 === 0 || step === STEPS - 1 }
                );
                if (prof)
                    prof.expectTrafficMs = Math.round(
                        performance.now() - tExpTraffic
                    );
                if (prof) {
                    prof.totalMs = Math.round(performance.now() - tStep);
                    stepProfiles.push(prof);
                    activeProfile = null;
                    console.log(
                        `[fuzz-profile] step ${step}: total=${prof.totalMs}ms | ` +
                            `paint=${prof.paintMs} open=${prof.openMs} ` +
                            `beginT=${prof.beginTrafficMs}(idle=${prof.beginIdleMs},settle=${prof.beginSettleMs},hit=${prof.baselineHit ? 1 : 0}) ` +
                            `apply=${prof.applyMs} ` +
                            `checkAll=${prof.checkAllMs}[conv=${prof.convergeMs}(${prof.convergePolls}p),comp=${prof.compositesMaxMs},waitC=${prof.waitCompileMaxMs},out=${prof.outlinesMaxMs}(${prof.outlinesPolls}p),bin=${prof.binaryMs}(fb=${prof.peerBinaryFallbacks}),tiles=${prof.tilesMaxMs}(${prof.tilesPolls}p)] ` +
                            `expT=${prof.expectTrafficMs}(sleep=${prof.expectTrafficSleepMs},fetch=${prof.expectTrafficFetchMs}) confirm=${prof.confirmMs}`
                    );
                }
                const diagnostics = async () => {
                    const engine = await window.page.evaluate(() => {
                        const bridge = (window as any).patchSyncEngine;
                        return {
                            touches: (bridge?._collaboratorTouches ?? [])
                                .slice(-12)
                                .map(
                                    (touch: any) => `${touch.seq} ${touch.path}`
                                ),
                            log: bridge?._changeLog?.length ?? null
                        };
                    });
                    const historyTail = await readChangeLogTail(
                        window.page,
                        10
                    );
                    return `change log:\n  ${historyTail.join('\n  ')}\nconsole:\n  ${(
                        consoleTails.get(window.page) ?? []
                    )
                        .filter((line) => !line.includes('409'))
                        .slice(-10)
                        .join(
                            '\n  '
                        )}\ncollaborator touches (log ${engine.log}):\n  ${engine.touches.join('\n  ')}`;
                };
                const failureText = async (reason: string) =>
                    `step ${step} (${description}): ${reason}\nchanged: ${changed.join(', ') || 'nothing'}\n${await diagnostics()}`;
                const failure = (reason: string) =>
                    new Error(
                        `step ${step} (${description}): ${reason}\nchanged: ${changed.join(', ') || 'nothing'}`
                    );

                if (edit.kind === 'undo' || edit.kind === 'redo') {
                    const isFeatureSurface = Boolean(edit.historyTargetKey);
                    const ownItems = isFeatureSurface
                        ? edit.kind === 'undo'
                            ? ownFeature
                            : redoableFeature
                        : edit.kind === 'undo'
                          ? items.filter(
                                (item) => item.group === group && !item.undone
                            )
                          : redoableFrom(group, edit.glyph, edit.master);
                    // A replay also recomposes automatic composites built on
                    // the glyph it restores, even ones its edit did not
                    // touch: keys that changed only in what alignment
                    // derives are not the edit itself (the composite check
                    // covers them). Similarly, restoring a metrics key in
                    // `props:<glyph>` recomputes that glyph's drawings against
                    // the current reference glyph (already checked by
                    // `metricsKeyMismatches`).
                    const metricsKeyChangedGlyphs = new Set<string>();
                    const layerMetricsKeysOf = (propsObj: any) =>
                        Object.entries(
                            (propsObj?.layers ?? {}) as Record<
                                string,
                                unknown[]
                            >
                        )
                            .sort(([a], [b]) => a.localeCompare(b))
                            .map(([id, entry]) => [
                                id,
                                entry?.[4] ?? null,
                                entry?.[5] ?? null
                            ]);
                    for (const key of changed) {
                        if (!key.startsWith('props:')) {
                            continue;
                        }
                        const prevProps = before[key]
                            ? JSON.parse(before[key])
                            : null;
                        const nextProps = after[key]
                            ? JSON.parse(after[key])
                            : null;
                        if (
                            prevProps?.leftMetricsKey !==
                                nextProps?.leftMetricsKey ||
                            prevProps?.rightMetricsKey !==
                                nextProps?.rightMetricsKey ||
                            JSON.stringify(layerMetricsKeysOf(prevProps)) !==
                                JSON.stringify(layerMetricsKeysOf(nextProps))
                        ) {
                            metricsKeyChangedGlyphs.add(
                                key.slice('props:'.length)
                            );
                        }
                    }
                    // Similarly, restoring a source glyph's drawing recomputes
                    // any glyph whose left/right metrics key references it
                    // (even if the key was added later by a collaborator).
                    // Only exclude the dependent drawing when its change is
                    // strictly width (for rightMetricsKey) or width + constant
                    // horizontal shift (for leftMetricsKey); exact values are
                    // already verified by `metricsKeyMismatches`.
                    const changedLayers = new Set(
                        changed.filter((key) => key.includes('/'))
                    );
                    const metricsKeyDependentSides = new Map<
                        string,
                        { left: boolean; right: boolean }
                    >();
                    let dependentChanged = true;
                    while (dependentChanged) {
                        dependentChanged = false;
                        for (const [glyph, glyphProps] of Object.entries(
                            snapshot.props
                        )) {
                            const glyphLeftKey = parseMetricsKey(
                                (glyphProps as any)?.leftMetricsKey
                            );
                            const glyphRightKey = parseMetricsKey(
                                (glyphProps as any)?.rightMetricsKey
                            );
                            const layerMeta = ((glyphProps as any)?.layers ??
                                {}) as Record<string, unknown[]>;
                            const prefix = `${glyph}/`;
                            for (const key of changedLayers) {
                                if (!key.startsWith(prefix)) {
                                    continue;
                                }
                                const layer = key.slice(prefix.length);
                                const leftKey =
                                    parseMetricsKey(layerMeta[layer]?.[4]) ??
                                    glyphLeftKey;
                                const rightKey =
                                    parseMetricsKey(layerMeta[layer]?.[5]) ??
                                    glyphRightKey;
                                const leftHit =
                                    !!leftKey &&
                                    changedLayers.has(`${leftKey[0]}/${layer}`);
                                const rightHit =
                                    !!rightKey &&
                                    changedLayers.has(
                                        `${rightKey[0]}/${layer}`
                                    );
                                if (!leftHit && !rightHit) {
                                    continue;
                                }
                                const prev = metricsKeyDependentSides.get(
                                    key
                                ) ?? { left: false, right: false };
                                const next = {
                                    left: prev.left || leftHit,
                                    right: prev.right || rightHit
                                };
                                if (
                                    !metricsKeyDependentSides.has(key) ||
                                    next.left !== prev.left ||
                                    next.right !== prev.right
                                ) {
                                    metricsKeyDependentSides.set(key, next);
                                    dependentChanged = true;
                                }
                            }
                        }
                    }
                    const ownChanged = changed.filter((key) => {
                        const slash = key.indexOf('/');
                        if (
                            slash > 0 &&
                            metricsKeyChangedGlyphs.has(key.slice(0, slash))
                        ) {
                            return false;
                        }
                        const depSides = metricsKeyDependentSides.get(key);
                        if (
                            depSides &&
                            onlyMetricsKeyGeometryChanged(
                                before[key],
                                after[key],
                                depSides.left
                            )
                        ) {
                            return false;
                        }
                        return (
                            withoutDerived(before[key]) !==
                            withoutDerived(after[key])
                        );
                    });
                    // Which own item, if any, this change reverts or restores.
                    // Check `target` first, then newest-to-oldest, so an older
                    // un-undone item whose `before` state matches `target.before`
                    // (e.g. after a collaborator removed the older item's edit)
                    // does not shadow `target`.
                    const matched = ownChanged.length
                        ? [
                              ...(target ? [target] : []),
                              ...ownItems.slice().reverse()
                          ].find((item) => {
                              const goal =
                                  edit.kind === 'undo'
                                      ? item.before
                                      : item.after;
                              return (
                                  ownChanged.every((key) =>
                                      item.changed.includes(key)
                                  ) &&
                                  item.changed.every((key) => {
                                      if (
                                          withoutDerived(after[key]) ===
                                          withoutDerived(goal[key])
                                      ) {
                                          return true;
                                      }
                                      // A non-originating glyph drawing that
                                      // cascaded via a metrics key when `item`
                                      // ran is not reverted if its metrics key
                                      // was later changed or cleared: the
                                      // replay leaves it untouched.
                                      const slash = key.indexOf('/');
                                      if (
                                          slash > 0 &&
                                          after[key] === before[key]
                                      ) {
                                          const glyph = key.slice(0, slash);
                                          const propsKey = `props:${glyph}`;
                                          const itemProps = item.after[propsKey]
                                              ? JSON.parse(item.after[propsKey])
                                              : item.before[propsKey]
                                                ? JSON.parse(
                                                      item.before[propsKey]
                                                  )
                                                : null;
                                          const currentProps = after[propsKey]
                                              ? JSON.parse(after[propsKey])
                                              : null;
                                          if (
                                              glyph !== item.historyGlyph &&
                                              (itemProps?.leftMetricsKey !==
                                                  currentProps?.leftMetricsKey ||
                                                  itemProps?.rightMetricsKey !==
                                                      currentProps?.rightMetricsKey) &&
                                              onlyMetricsKeyGeometryChanged(
                                                  item.before[key],
                                                  item.after[key],
                                                  true
                                              )
                                          ) {
                                              return true;
                                          }
                                      }
                                      // Redoing an automatic-alignment-off edit
                                      // flips `automatic` back to false without
                                      // reverting derived width/translations
                                      // that its undo recomposed against
                                      // updated base glyphs.
                                      return (
                                          edit.kind === 'redo' &&
                                          isAutomaticComposite(
                                              item.before[key]
                                          ) &&
                                          !isAutomaticComposite(
                                              item.after[key]
                                          ) &&
                                          withoutCompositePlacement(
                                              after[key]
                                          ) ===
                                              withoutCompositePlacement(
                                                  goal[key]
                                              ) &&
                                          compositePlacementKey(after[key]) ===
                                              compositePlacementKey(before[key])
                                      );
                                  })
                              );
                          })
                        : undefined;
                    // When a collaborator edited the same glyph since, the
                    // undo reverts only this history’s part (a selective
                    // undo): it may touch no data its own edit did not.
                    const selective = matched
                        ? undefined
                        : ownChanged.length > 0
                          ? [
                                ...(target ? [target] : []),
                                ...ownItems.slice().reverse()
                            ].find(
                                (item) =>
                                    !isClean(item) &&
                                    ownChanged.every((key) =>
                                        item.changed.includes(key)
                                    )
                            )
                          : undefined;
                    if (ownChanged.length && !matched && !selective) {
                        throw failure(
                            `${edit.kind} changed data that is not this history’s own edit`
                        );
                    }
                    if (crossUser && ownChanged.length) {
                        throw new Error(
                            await failureText(
                                `${edit.kind} on a glyph this history never edited changed the font`
                            )
                        );
                    }
                    // Undo must not be refused where its target is certain:
                    // this history’s most recent edit, made on this glyph,
                    // untouched since. Other targets depend on the layer
                    // and font-wide scopes; there only the author rule holds.
                    const certain =
                        !!target &&
                        (isFeatureSurface
                            ? target.historyGlyph === '#feature'
                            : target.historyGlyph === edit.glyph) &&
                        ownItems.at(-1) === target;
                    if (
                        target &&
                        certain &&
                        isClean(target) &&
                        matched !== target
                    ) {
                        record(
                            await failureText(
                                `${target.description} entries: ${target.changed.join(', ')}`
                            )
                        );
                        throw failure(
                            `${edit.kind} of “${target.description}” was refused or reverted something else, though nobody has touched its data since`
                        );
                    }
                    const reverted = matched ?? selective;
                    changeLog.push({
                        step,
                        keys: changed,
                        by: reverted ?? null
                    });
                    if (reverted) {
                        reverted.undone = edit.kind === 'undo';
                        reverted.undoneAt =
                            edit.kind === 'undo' ? step : undefined;
                        if (edit.kind === 'redo') {
                            // Redo pushes the item back onto the top of the
                            // real undo stack after any edits made since it
                            // was undone, so ownItems.at(-1) must reflect it.
                            const idx = items.indexOf(reverted);
                            if (idx >= 0) {
                                items.splice(idx, 1);
                                items.push(reverted);
                            }
                        }
                        const stack = redoStacks.get(group) ?? [];
                        redoStacks.set(
                            group,
                            edit.kind === 'undo'
                                ? [...stack, reverted]
                                : stack.filter((item) => item !== reverted)
                        );
                    }
                } else {
                    if (!changed.length) {
                        throw failure('the edit changed nothing');
                    }
                    const extended = isExtendedFuzzEdit(edit);
                    const staticHistoryGlyph = extended
                        ? null
                        : historyGlyphOf(edit);
                    const historyMeta =
                        extended || staticHistoryGlyph !== null
                            ? appliedHistoryMeta
                            : {
                                  historyGlyph: null,
                                  fontWide: false,
                                  glyphWide: false
                              };
                    const historyGlyph = extended
                        ? historyMeta.historyGlyph
                        : staticHistoryGlyph;
                    const isDedicatedSurface =
                        historyGlyph !== null && historyGlyph.startsWith('#');
                    items.push({
                        group,
                        historyGlyph,
                        fontWide:
                            historyGlyph !== null &&
                            !isDedicatedSurface &&
                            historyMeta.fontWide,
                        glyphWide:
                            historyGlyph !== null &&
                            !isDedicatedSurface &&
                            historyMeta.glyphWide,
                        master: edit.master,
                        description,
                        changed,
                        before,
                        after,
                        step,
                        undone: false
                    });
                    // A new edit discards redo only on its own surface; see
                    // `redoableFrom`.
                    changeLog.push({ step, keys: changed, by: null });
                }
            };

            // ── Phase 1: one window at a time ────────────────────────────
            let step = 0;
            const midLoopOfflineStep =
                STEPS >= 10 ? Math.floor(STEPS * 0.35) : -1;
            const midLoopWsDropStep = STEPS >= 4 ? Math.floor(STEPS / 2) : -1;
            const midLoopReorderStep =
                STEPS >= 10 ? Math.floor(STEPS * 0.7) : -1;
            for (; step < STEPS; step++) {
                await runStep(step);
                if (step === midLoopOfflineStep) {
                    record(
                        `mid-loop micro-offline at step ${step}: O2 offline (2 edits + 1 undo)`
                    );
                    const before = flatten(snapshot);
                    const offlineOutline = outlineEdit('o');
                    const offlineAnchor = anchorEdit('o');
                    let afterOutline: Record<string, string> = before;
                    let afterAnchor: Record<string, string> = before;
                    await ownerSecondContext.setOffline(true);
                    try {
                        await applyFuzzEdit(ownerSecondPage, offlineOutline, {
                            awaitCloud: false
                        });
                        afterOutline = flatten(
                            (await readFuzzConvergeState(ownerSecondPage))
                                .snapshot
                        );
                        await applyFuzzEdit(ownerSecondPage, offlineAnchor, {
                            awaitCloud: false
                        });
                        afterAnchor = flatten(
                            (await readFuzzConvergeState(ownerSecondPage))
                                .snapshot
                        );
                        await applyFuzzEdit(
                            ownerSecondPage,
                            {
                                kind: 'undo',
                                glyph: 'o',
                                master: offlineAnchor.master
                            },
                            { awaitCloud: false }
                        );
                    } finally {
                        await ownerSecondContext.setOffline(false);
                    }
                    snapshot = await checkAll(
                        `after mid-loop micro-offline at step ${step}`,
                        { convergeTimeout: 180000 }
                    );
                    const outlineChanged = changedKeys(before, afterOutline);
                    const anchorChanged = changedKeys(
                        afterOutline,
                        afterAnchor
                    );
                    const o2Group: HistoryGroup = 'owner-second-browser';
                    const midOutlineStep = step + 0.4;
                    const midAnchorStep = step + 0.5;
                    const midUndoStep = step + 0.6;
                    const prevO2Redo = redoStacks.get(o2Group) ?? [];
                    // FH-160: never discard redo entries globally here; like
                    // `runStep()`, `redoableFrom(group, glyph, station)`
                    // filters per-surface against `items` so `o`'s edits
                    // supersede older undone edits on `o` without erasing
                    // font-wide undone items on unrelated glyph surfaces.
                    const nextO2Redo = [...prevO2Redo];
                    if (outlineChanged.length) {
                        changeLog.push({
                            step: midOutlineStep,
                            keys: outlineChanged,
                            by: null
                        });
                        items.push({
                            group: o2Group,
                            historyGlyph: 'o',
                            fontWide: false,
                            glyphWide: false,
                            master: offlineOutline.master,
                            description: `O2 mid-loop ${describeFuzzEdit(offlineOutline)}`,
                            changed: outlineChanged,
                            before,
                            after: afterOutline,
                            step: midOutlineStep,
                            undone: false
                        });
                    }
                    if (anchorChanged.length) {
                        const anchorItem: HistoryItem = {
                            group: o2Group,
                            historyGlyph: 'o',
                            fontWide: false,
                            glyphWide: false,
                            master: offlineAnchor.master,
                            description: `O2 mid-loop ${describeFuzzEdit(offlineAnchor)}`,
                            changed: anchorChanged,
                            before: afterOutline,
                            after: afterAnchor,
                            step: midAnchorStep,
                            undone: true,
                            undoneAt: midUndoStep
                        };
                        changeLog.push({
                            step: midAnchorStep,
                            keys: anchorChanged,
                            by: null
                        });
                        items.push(anchorItem);
                        changeLog.push({
                            step: midUndoStep,
                            keys: anchorChanged,
                            by: anchorItem
                        });
                        nextO2Redo.push(anchorItem);
                    }
                    redoStacks.set(o2Group, nextO2Redo);
                }
                if (step === midLoopWsDropStep) {
                    record(
                        `mid-loop WS drop at step ${step}: closing O2 sockets`
                    );
                    try {
                        const closedCore = await ownerSecondPage.evaluate(
                            () => {
                                const w = window as any;
                                const session = w.cloudPlugin?._liveSession;
                                const states: Map<string, any> | undefined =
                                    session?._transportStates;
                                if (!states) return false;
                                const getAdapter = (st: any) =>
                                    st &&
                                    (st.kind === 'socket' ||
                                        st.kind === 'draining' ||
                                        st.kind === 'connecting')
                                        ? st.adapter
                                        : null;
                                const core = getAdapter(
                                    states.get('font-core')
                                );
                                const hadOpenCore =
                                    core?._ws?.readyState === WebSocket.OPEN;
                                w.__fuzzMidLoopPrevCoreWs = hadOpenCore
                                    ? core._ws
                                    : null;
                                for (const [docId, st] of states) {
                                    const adapter = getAdapter(st);
                                    if (
                                        (docId === 'font-core' ||
                                            docId.startsWith('glyph:')) &&
                                        adapter?._ws?.readyState ===
                                            WebSocket.OPEN
                                    ) {
                                        adapter._ws.close(
                                            4000,
                                            'fuzz-mid-loop'
                                        );
                                    }
                                }
                                return hadOpenCore;
                            }
                        );
                        if (closedCore) {
                            await expect
                                .poll(
                                    () =>
                                        ownerSecondPage.evaluate(async () => {
                                            const w = window as any;
                                            const session =
                                                w.cloudPlugin?._liveSession;
                                            const coreSt =
                                                session?.getGlyphTransportState?.(
                                                    'font-core'
                                                );
                                            const core =
                                                coreSt &&
                                                (coreSt.kind === 'socket' ||
                                                    coreSt.kind ===
                                                        'draining' ||
                                                    coreSt.kind ===
                                                        'connecting')
                                                    ? coreSt.adapter
                                                    : null;
                                            const reconnected =
                                                !!core?._ws &&
                                                core._ws !==
                                                    w.__fuzzMidLoopPrevCoreWs &&
                                                core._ws.readyState ===
                                                    WebSocket.OPEN &&
                                                core.initialSyncState?.kind ===
                                                    'synced';
                                            if (!reconnected) return false;
                                            const unsettled =
                                                (await session?.settleLiveDocuments?.()) ??
                                                [];
                                            return unsettled.length === 0;
                                        }),
                                    {
                                        timeout: 60000,
                                        intervals: [50, 100, 250],
                                        message: `mid-loop WS drop at step ${step}: O2 font-core reconnected and settled`
                                    }
                                )
                                .toBe(true);
                        }
                    } finally {
                        await ownerSecondPage
                            .evaluate(() => {
                                delete (window as any).__fuzzMidLoopPrevCoreWs;
                            })
                            .catch(() => {});
                        await waitForCloudLiveIdle(ownerSecondPage, 120000);
                    }
                    await converge(
                        `after mid-loop WS drop at step ${step}`,
                        180000
                    );
                }
                if (step === midLoopReorderStep) {
                    record(
                        `mid-loop HTTP /live reorder at step ${step}: delaying first GET /live on I`
                    );
                    const before = flatten(snapshot);
                    const mainReorderEdit = outlineEdit('a');
                    const ownerSecondReorderEdit = outlineEdit(P);
                    let reorderDelayLeft = 1;
                    const isBenignRouteError = (err: unknown) => {
                        const msg =
                            err instanceof Error ? err.message : String(err);
                        return /Route is already handled|Target page, context or browser has been closed|Request is already handled/i.test(
                            msg
                        );
                    };
                    const reorderHandler = async (route: any) => {
                        try {
                            if (
                                route.request().method() === 'GET' &&
                                reorderDelayLeft > 0
                            ) {
                                reorderDelayLeft -= 1;
                                await new Promise<void>((resolve) =>
                                    setTimeout(resolve, 300)
                                );
                            }
                            await route.fallback();
                        } catch (err) {
                            if (!isBenignRouteError(err)) {
                                throw err;
                            }
                        }
                    };
                    let midReorderSnapshot: FuzzSnapshot;
                    try {
                        await inviteePage.route('**/live*', reorderHandler);
                        await Promise.all([
                            applyFuzzEdit(mainPage, mainReorderEdit, {
                                awaitCloud: false
                            }),
                            applyFuzzEdit(
                                ownerSecondPage,
                                ownerSecondReorderEdit,
                                {
                                    awaitCloud: false
                                }
                            )
                        ]);
                        midReorderSnapshot = await converge(
                            `after mid-loop HTTP /live reorder at step ${step}`,
                            180000
                        );
                    } finally {
                        await inviteePage
                            .unroute('**/live*', reorderHandler)
                            .catch(() => {});
                    }
                    snapshot = await checkAll(
                        `after mid-loop HTTP /live reorder at step ${step}`,
                        { convergedSnapshot: midReorderSnapshot }
                    );
                    const after = flatten(snapshot);
                    const changed = changedKeys(before, after);
                    if (changed.length) {
                        const midStep = step + 0.5;
                        changeLog.push({
                            step: midStep,
                            keys: changed,
                            by: null
                        });
                        const pChanged = changed.filter(
                            (key) =>
                                key.startsWith(`${P}/`) || key === `props:${P}`
                        );
                        const aChanged = changed.filter(
                            (key) => !pChanged.includes(key)
                        );
                        if (aChanged.length) {
                            items.push({
                                group: 'owner',
                                historyGlyph: 'a',
                                fontWide: false,
                                glyphWide: false,
                                master: mainReorderEdit.master,
                                description: `M mid-loop ${describeFuzzEdit(mainReorderEdit)}`,
                                changed: aChanged,
                                before,
                                after,
                                step: midStep,
                                undone: false
                            });
                        }
                        if (pChanged.length) {
                            items.push({
                                group: 'owner-second-browser',
                                historyGlyph: P,
                                fontWide: false,
                                glyphWide: false,
                                master: ownerSecondReorderEdit.master,
                                description: `O2 mid-loop ${describeFuzzEdit(ownerSecondReorderEdit)}`,
                                changed: pChanged,
                                before,
                                after,
                                step: midStep,
                                undone: false
                            });
                        }
                    }
                }
                if (STOP_AT !== null && step >= STOP_AT) {
                    printProfileSummary();
                    record(`stopped at step ${step}`);
                    return;
                }
            }
            printProfileSummary();

            // ── Phase 2: all windows edit at once, each on its own glyphs ─
            // Concurrent edits to one glyph may leave a composite where its
            // other author put it; separate families keep the expected
            // result defined.
            const families: Array<() => FuzzEdit> = [
                () => (random() < 0.5 ? outlineEdit('l') : widthEdit('l')),
                () => pick([outlineEdit, anchorEdit, widthEdit])('a'),
                () => pick([outlineEdit, anchorEdit, widthEdit])('o'),
                () => outlineEdit(pick(FUZZ_MARKS)),
                () => pick([kernEdit, kernDeleteEdit])(),
                // Feature code, the catalog and kerning groups: font-wide
                // data in rooms of their own.
                () => pick([featureEdit, unicodeEdit, kernGroupEdit])()
            ];
            for (let round = 0; round < 3; round++) {
                const order = [...families].sort(() => random() - 0.5);
                const plan = windows.map((window, index) => ({
                    window,
                    edits: [order[index](), order[index]()]
                }));
                for (const { window, edits } of plan) {
                    for (const edit of edits) {
                        record(
                            `burst ${round}: ${window.name} ${describeFuzzEdit(edit)}`
                        );
                    }
                }
                await paintTiles();
                await Promise.all(
                    plan.map(async ({ window, edits }) => {
                        for (const edit of edits) {
                            await applyFuzzEdit(window.page, edit);
                        }
                    })
                );
                snapshot = await checkAll(`burst ${round}`);
                step++;
            }

            // ── Phase 2b: two windows write one kerning pair at once ─────
            // Both values are legal; every window must end with the same one.
            // Meanwhile another window deletes a pair, and the linked
            // windows edit feature code and the catalog.
            {
                const station = pick(FUZZ_STATIONS).id;
                const pair = pick(FUZZ_KERN_PAIRS);
                const current = snapshot.kerning[station]?.[pair] ?? 0;
                // A third window deletes (or sets) a different pair.
                const otherPair = pick(
                    FUZZ_KERN_PAIRS.filter((other) => other !== pair)
                );
                const otherPairEdit: FuzzEdit =
                    snapshot.kerning[station]?.[otherPair] !== undefined
                        ? {
                              kind: 'kern-delete',
                              master: station,
                              pair: otherPair
                          }
                        : {
                              kind: 'kern',
                              master: station,
                              pair: otherPair,
                              value: delta(8) * 10
                          };
                const plan: Array<[FuzzWindow, FuzzEdit]> = [
                    [
                        windows[0],
                        {
                            kind: 'kern',
                            master: station,
                            pair,
                            value: current + 30
                        }
                    ],
                    [
                        windows[3],
                        {
                            kind: 'kern',
                            master: station,
                            pair,
                            value: current - 30
                        }
                    ],
                    [windows[2], otherPairEdit],
                    [windows[1], featureEdit()],
                    [windows[4], unicodeEdit()]
                ];
                for (const [window, edit] of plan) {
                    record(
                        `same pair: ${window.name} ${describeFuzzEdit(edit)}`
                    );
                }
                await paintTiles();
                await Promise.all(
                    plan.map(([window, edit]) =>
                        applyFuzzEdit(window.page, edit)
                    )
                );
                snapshot = await checkAll('same kerning pair at once');
                const settled = snapshot.kerning[station]?.[pair] ?? 0;
                expect(
                    [current + 30, current - 30],
                    `same pair: ${pair}/${station} settles on one of the two values`
                ).toContain(settled);
                step++;
            }

            // ── Phase 2c: a glyph is added, referenced, renamed, edited and deleted ──
            // Each step in another window; every window must follow, including
            // cross-shard reference rewrites (components, metrics keys, kerning,
            // groups) and font-deps pruning on delete.
            {
                const added = 'fuzz.new';
                const renamed = 'fuzz.renamed';
                const referencing = 'fuzz.comp';
                const presence = async (names: string[]) =>
                    JSON.stringify(
                        await Promise.all(
                            windows.map((window) =>
                                window.page.evaluate(
                                    (list) =>
                                        list.map(
                                            (name: string) =>
                                                !!(
                                                    window as any
                                                ).currentFontModel?.findGlyph?.(
                                                    name
                                                )
                                        ),
                                    names
                                )
                            )
                        )
                    );
                const expectPresence = async (
                    label: string,
                    expected: boolean[],
                    names: string[] = [added, renamed]
                ) => {
                    await expect
                        .poll(() => presence(names), {
                            timeout: 90000,
                            message: `glyph lifecycle: ${label}`
                        })
                        .toBe(JSON.stringify(windows.map(() => expected)));
                };
                // The invited editor adds it: its room is created on an
                // editor's write too.
                record(`glyph lifecycle: I adds ${added}`);
                await inviteePage.evaluate((name) => {
                    (window as any).currentFontModel.addGlyph(name, 'Base');
                }, added);
                await expectPresence('added', [true, false]);
                // Owner adds a referencing glyph (`fuzz.comp`) with a component
                // and metrics key pointing at `fuzz.new`, plus a kerning pair
                // and group membership, to exercise cross-shard rename & delete.
                record(
                    `glyph lifecycle: M adds ${referencing} referencing ${added}`
                );
                await mainPage.evaluate(
                    async ({ target, comp }) => {
                        const w = window as any;
                        const font = w.currentFontModel;
                        const bridge = w.patchSyncEngine;
                        font.addGlyph(comp, 'Base');
                        bridge.beginTransaction(
                            'Add referenced glyph links',
                            null,
                            {
                                compileChangeSource: 'component-property',
                                compileEditType: null
                            }
                        );
                        try {
                            const compGlyph = font.findGlyph(comp);
                            for (const drawing of compGlyph.drawings ?? []) {
                                drawing.addComponent(target, {
                                    translation: [0, 0],
                                    scale: [1, 1],
                                    rotation: 0,
                                    skew: [0, 0]
                                });
                            }
                            const compM1 = compGlyph.findDrawingById?.('M1');
                            if (compM1) {
                                compM1.leftMetricsKey = `=${target}`;
                            }
                            compGlyph.rightMetricsKey = `=${target}`;
                            const station = font.stations.find(
                                (s: any) => s.id === 'M1'
                            );
                            if (station) {
                                station.kerning = {
                                    ...station.kerning,
                                    [`${target}:o`]: -25
                                };
                                station.kerning_rtl = {
                                    ...station.kerning_rtl,
                                    [`${target}:alef-ar`]: -35
                                };
                            }
                            const firstGroups = JSON.parse(
                                JSON.stringify(font.first_kern_groups ?? {})
                            );
                            firstGroups.L = [
                                ...(firstGroups.L ?? []).filter(
                                    (m: string) => m !== target
                                ),
                                target
                            ];
                            font.first_kern_groups = firstGroups;
                            const secondGroups = JSON.parse(
                                JSON.stringify(font.second_kern_groups ?? {})
                            );
                            secondGroups.BEH = [
                                ...(secondGroups.BEH ?? []).filter(
                                    (m: string) => m !== target
                                ),
                                target
                            ];
                            font.second_kern_groups = secondGroups;
                        } finally {
                            bridge.endTransaction();
                        }
                        await bridge.waitForPendingCloudCommits?.();
                    },
                    { target: added, comp: referencing }
                );
                await expectPresence(
                    'referencing added',
                    [true, false, true],
                    [added, renamed, referencing]
                );
                snapshot = await checkAll('glyph lifecycle: referenced added');
                expect(snapshot.deps[referencing]?.[added]).toBe('both');
                // Another browser renames it while the adding window has it.
                record(`glyph lifecycle: O2 renames ${added} to ${renamed}`);
                await ownerSecondPage.evaluate(
                    ({ from, to }) => {
                        (window as any).currentFontModel.renameGlyphs(
                            new Map([[from, to]])
                        );
                    },
                    { from: added, to: renamed }
                );
                await expectPresence('renamed', [false, true]);
                snapshot = await checkAll('glyph lifecycle: referenced rename');
                expect(
                    (snapshot.glyphs[referencing] as any)?.M1?.shapes?.[0]
                        ?.reference,
                    'component reference followed glyph rename'
                ).toBe(renamed);
                expect(
                    (snapshot.props[referencing] as any)?.rightMetricsKey,
                    'metrics key followed glyph rename'
                ).toBe(`=${renamed}`);
                expect(
                    (snapshot.props[referencing] as any)?.layers?.M1?.[4],
                    'drawing-level leftMetricsKey followed glyph rename'
                ).toBe(`==${renamed}`);
                expect(
                    snapshot.kerning.M1?.[`${renamed}:o`],
                    'kerning pair followed glyph rename'
                ).toBe(-25);
                expect(
                    snapshot.kerningRtl.M1?.[`${renamed}:alef-ar`],
                    'RTL kerning pair followed glyph rename'
                ).toBe(-35);
                expect(
                    snapshot.groups.first?.L ?? [],
                    'kerning group followed glyph rename'
                ).toContain(renamed);
                expect(
                    snapshot.groups.second?.BEH ?? [],
                    'second kerning group followed glyph rename'
                ).toContain(renamed);
                expect(snapshot.deps[referencing]?.[renamed]).toBe('both');
                // Undo and redo the glyph rename on O2, verifying all
                // component, metrics-key, kerning, group and deps references
                // revert and re-apply cleanly across all 5 windows.
                record(
                    `glyph lifecycle: O2 undoes rename ${renamed} -> ${added}`
                );
                await ownerSecondPage.evaluate(async () => {
                    const w = window as any;
                    w.patchSyncEngine.undo();
                    await w.patchSyncEngine.waitForPendingCloudCommits?.();
                });
                await expectPresence('rename undone', [true, false]);
                snapshot = await checkAll('glyph lifecycle: rename undone');
                expect(
                    (snapshot.glyphs[referencing] as any)?.M1?.shapes?.[0]
                        ?.reference,
                    'component reference reverted on glyph-rename undo'
                ).toBe(added);
                expect(
                    (snapshot.props[referencing] as any)?.rightMetricsKey,
                    'metrics key reverted on glyph-rename undo'
                ).toBe(`=${added}`);
                expect(
                    snapshot.kerning.M1?.[`${added}:o`],
                    'kerning pair reverted on glyph-rename undo'
                ).toBe(-25);
                expect(snapshot.deps[referencing]?.[added]).toBe('both');
                record(
                    `glyph lifecycle: O2 redoes rename ${added} -> ${renamed}`
                );
                await ownerSecondPage.evaluate(async () => {
                    const w = window as any;
                    w.patchSyncEngine.redo();
                    await w.patchSyncEngine.waitForPendingCloudCommits?.();
                });
                await expectPresence('rename redone', [false, true]);
                snapshot = await checkAll('glyph lifecycle: rename redone');
                expect(
                    (snapshot.glyphs[referencing] as any)?.M1?.shapes?.[0]
                        ?.reference,
                    'component reference restored on glyph-rename redo'
                ).toBe(renamed);
                expect(snapshot.deps[referencing]?.[renamed]).toBe('both');
                // Cross-author undo refusal: M touches `renamed`, then O2
                // attempts to undo its rename (must be refused).
                record(
                    `glyph lifecycle: M edits ${renamed}/M1 width, then O2 rename undo must be refused`
                );
                await mainPage.evaluate(
                    async ({ name }) => {
                        const w = window as any;
                        const bridge = w.patchSyncEngine;
                        bridge.beginTransaction(
                            'Peer touch renamed glyph',
                            null,
                            {
                                compileChangeSource: 'keyboard-sidebearing',
                                compileEditType: null
                            }
                        );
                        try {
                            const d = w.currentFontModel
                                .findGlyph(name)
                                ?.findDrawingById('M1');
                            if (d) {
                                d.width = (d.width ?? 400) + 17;
                            }
                        } finally {
                            bridge.endTransaction();
                        }
                        await bridge.waitForPendingCloudCommits?.();
                    },
                    { name: renamed }
                );
                await converge('after M edits renamed glyph', 90000);
                await ownerSecondPage.evaluate(async () => {
                    const w = window as any;
                    try {
                        w.patchSyncEngine.undo();
                    } catch {
                        // Refused by author-only undo.
                    }
                    await w.patchSyncEngine.waitForPendingCloudCommits?.();
                });
                await expectPresence('rename undo refused', [false, true]);
                snapshot = await checkAll(
                    'glyph lifecycle: rename undo refused'
                );
                const width = 400 + delta(50);
                const station = pick(FUZZ_STATIONS).id;
                record(
                    `glyph lifecycle: O2 sets ${renamed}/${station} width ${width}`
                );
                await ownerSecondPage.evaluate(
                    ({ name, layerId: drawingId, value }) => {
                        const w = window as any;
                        const bridge = w.patchSyncEngine;
                        bridge.beginTransaction('Set width', null, {
                            compileChangeSource: 'keyboard-sidebearing',
                            compileEditType: null
                        });
                        try {
                            w.currentFontModel
                                .findGlyph(name)
                                .findDrawingById(drawingId).width = value;
                        } finally {
                            bridge.endTransaction();
                        }
                    },
                    { name: renamed, layerId: station, value: width }
                );
                await expect
                    .poll(
                        async () =>
                            JSON.stringify(
                                await Promise.all(
                                    windows.map((window) =>
                                        window.page.evaluate(
                                            ({ name, layerId: drawingId }) =>
                                                (window as any).currentFontModel
                                                    ?.findGlyph?.(name)
                                                    ?.findDrawingById?.(
                                                        drawingId
                                                    )?.width ?? null,
                                            { name: renamed, layerId: station }
                                        )
                                    )
                                )
                            ),
                        {
                            timeout: 90000,
                            message:
                                'glyph lifecycle: the width reaches every window'
                        }
                    )
                    .toBe(JSON.stringify(windows.map(() => width)));
                // FG-1 (Cycle 62): linked-window (L1) multi-glyph duplicateGlyphs
                // (Cmd+D) + Undo/Redo across all 5 windows, verifying glyphOrder
                // adjacency, codepoint stripping, remapped background_layer_id,
                // component/metrics-key/font-deps preservation, and shard
                // tombstoning/resurrection.
                {
                    const dupReferencing = `${referencing}.001`;
                    const dupRenamed = `${renamed}.001`;
                    const dupCodepoint = 0xe777;
                    record(
                        `glyph lifecycle (FG-1): M adds background on ${referencing}/M1 and U+E777 on ${renamed}`
                    );
                    await mainPage.evaluate(
                        async ({ comp, target, cp }) => {
                            const w = window as any;
                            const font = w.currentFontModel;
                            const bridge = w.patchSyncEngine;
                            bridge.beginTransaction(
                                'Add background and codepoint for duplicateGlyphs',
                                null,
                                {
                                    compileChangeSource: 'model-edit',
                                    compileEditType: null
                                }
                            );
                            try {
                                const compGlyph = font.findGlyph(comp);
                                const compM1 =
                                    compGlyph?.findDrawingById?.('M1');
                                if (compGlyph && compM1) {
                                    compGlyph.addBackgroundDrawing(compM1);
                                }
                                const targetGlyph = font.findGlyph(target);
                                if (targetGlyph) {
                                    targetGlyph.codepoints = [cp];
                                }
                            } finally {
                                bridge.endTransaction();
                            }
                            await bridge.waitForPendingCloudCommits?.();
                        },
                        { comp: referencing, target: renamed, cp: dupCodepoint }
                    );
                    await converge(
                        'glyph lifecycle (FG-1): setup bg and codepoint',
                        90000
                    );

                    const verifyDuplicateInvariants = async (
                        stage: string,
                        snap: FuzzSnapshot
                    ) => {
                        const perWindow = await Promise.all(
                            windows.map((win) =>
                                win.page.evaluate(
                                    ({ comp, target, dupComp, dupTarget }) => {
                                        const w = window as any;
                                        const font = w.currentFontModel;
                                        const bridge = w.patchSyncEngine;
                                        const order: string[] =
                                            bridge?.fontMap
                                                ?.get?.('glyphOrder')
                                                ?.toArray?.() ?? [];
                                        const srcComp = font.findGlyph(comp);
                                        const dupCompG =
                                            font.findGlyph(dupComp);
                                        const srcTarget =
                                            font.findGlyph(target);
                                        const dupTargetG =
                                            font.findGlyph(dupTarget);
                                        const findM1 = (g: any) =>
                                            g?.drawings?.find(
                                                (d: any) =>
                                                    d?.getStation?.()?.id ===
                                                    'M1'
                                            );
                                        const srcM1 = findM1(srcComp);
                                        const dupM1 = findM1(dupCompG);
                                        const dupBgId =
                                            dupM1?.data?.background_layer_id ??
                                            null;
                                        const dupBg = dupBgId
                                            ? dupCompG?.findDrawingById?.(
                                                  dupBgId
                                              )
                                            : null;
                                        const firstShape = dupM1?.shapes?.[0];
                                        const compRef =
                                            firstShape?.asComponent?.()
                                                ?.reference ??
                                            firstShape?.data?.Component
                                                ?.reference ??
                                            null;
                                        return {
                                            compAdjacent:
                                                order.indexOf(dupComp) ===
                                                order.indexOf(comp) + 1,
                                            targetAdjacent:
                                                order.indexOf(dupTarget) ===
                                                order.indexOf(target) + 1,
                                            srcCodepoints: [
                                                ...(srcTarget?.codepoints ?? [])
                                            ],
                                            dupCodepoints: [
                                                ...(dupTargetG?.codepoints ??
                                                    [])
                                            ],
                                            distinctM1Id:
                                                Boolean(dupM1?.id) &&
                                                dupM1.id !== srcM1?.id,
                                            distinctBgId:
                                                Boolean(dupBgId) &&
                                                dupBgId !==
                                                    (srcM1?.data
                                                        ?.background_layer_id ??
                                                        null),
                                            bgBacklinkOk:
                                                dupBg?.data?.is_background ===
                                                    true &&
                                                dupBg?.data
                                                    ?.background_layer_id ===
                                                    dupM1?.id,
                                            dupM1Id: dupM1?.id ?? null,
                                            dupBgId,
                                            compRef,
                                            rightMetricsKey:
                                                dupCompG?.rightMetricsKey ??
                                                null,
                                            leftMetricsKey:
                                                dupM1?.leftMetricsKey ?? null
                                        };
                                    },
                                    {
                                        comp: referencing,
                                        target: renamed,
                                        dupComp: dupReferencing,
                                        dupTarget: dupRenamed
                                    }
                                )
                            )
                        );
                        const refIds = perWindow[0];
                        for (let i = 0; i < windows.length; i += 1) {
                            const r = perWindow[i];
                            const label = `glyph lifecycle (FG-1) ${stage} [${windows[i].name}]`;
                            expect(r.compAdjacent, `${label}: comp order`).toBe(
                                true
                            );
                            expect(
                                r.targetAdjacent,
                                `${label}: target order`
                            ).toBe(true);
                            expect(
                                r.srcCodepoints,
                                `${label}: source codepoints preserved`
                            ).toEqual([dupCodepoint]);
                            expect(
                                r.dupCodepoints,
                                `${label}: duplicate codepoints stripped`
                            ).toEqual([]);
                            expect(
                                r.distinctM1Id,
                                `${label}: remapped M1 id`
                            ).toBe(true);
                            expect(
                                r.distinctBgId,
                                `${label}: remapped background_layer_id`
                            ).toBe(true);
                            expect(
                                r.bgBacklinkOk,
                                `${label}: background backlink`
                            ).toBe(true);
                            expect(
                                r.dupM1Id,
                                `${label}: consistent dupM1Id`
                            ).toBe(refIds.dupM1Id);
                            expect(
                                r.dupBgId,
                                `${label}: consistent dupBgId`
                            ).toBe(refIds.dupBgId);
                            expect(
                                r.compRef,
                                `${label}: component reference`
                            ).toBe(renamed);
                            expect(
                                r.rightMetricsKey,
                                `${label}: rightMetricsKey`
                            ).toBe(`=${renamed}`);
                            expect(
                                r.leftMetricsKey,
                                `${label}: drawing leftMetricsKey`
                            ).toBe(`==${renamed}`);
                        }
                        expect(
                            snap.deps[dupReferencing]?.[renamed],
                            `glyph lifecycle (FG-1) ${stage}: font-deps`
                        ).toBe('both');
                    };

                    record(
                        `glyph lifecycle (FG-1): L1 duplicates ${referencing} and ${renamed}`
                    );
                    const createdDupNames = await linkedPage.evaluate(
                        ({ comp, target }) =>
                            (window as any).currentFontModel
                                .duplicateGlyphs([comp, target])
                                .map((g: any) => g.name),
                        { comp: referencing, target: renamed }
                    );
                    expect(
                        createdDupNames.slice().sort(),
                        'glyph lifecycle (FG-1): L1 created expected duplicate names'
                    ).toEqual([dupReferencing, dupRenamed].sort());
                    await mainPage.evaluate(async () => {
                        await (
                            window as any
                        ).patchSyncEngine.waitForPendingCloudCommits?.();
                    });
                    await expectPresence(
                        'duplicated',
                        [true, true],
                        [dupReferencing, dupRenamed]
                    );
                    snapshot = await checkAll(
                        'glyph lifecycle (FG-1): duplicated'
                    );
                    await verifyDuplicateInvariants('duplicated', snapshot);

                    record(
                        `glyph lifecycle (FG-1): L1 undoes duplicateGlyphs(${referencing}, ${renamed})`
                    );
                    const dupUndone = await linkedPage.evaluate(() =>
                        Boolean((window as any).patchSyncEngine.undo())
                    );
                    expect(
                        dupUndone,
                        'glyph lifecycle (FG-1): L1 undid multi-glyph duplicateGlyphs'
                    ).toBe(true);
                    await mainPage.evaluate(async () => {
                        await (
                            window as any
                        ).patchSyncEngine.waitForPendingCloudCommits?.();
                    });
                    await expectPresence(
                        'duplicate undone',
                        [false, false],
                        [dupReferencing, dupRenamed]
                    );
                    snapshot = await checkAll(
                        'glyph lifecycle (FG-1): duplicate undone'
                    );
                    expect(
                        snapshot.deps[dupReferencing],
                        'glyph lifecycle (FG-1): undone duplicate cleared font-deps'
                    ).toBeUndefined();
                    const orderHasDupsAfterUndo = await Promise.all(
                        windows.map((win) =>
                            win.page.evaluate(
                                ({ dupComp, dupTarget }) => {
                                    const order: string[] =
                                        (window as any).patchSyncEngine?.fontMap
                                            ?.get?.('glyphOrder')
                                            ?.toArray?.() ?? [];
                                    return (
                                        order.includes(dupComp) ||
                                        order.includes(dupTarget)
                                    );
                                },
                                {
                                    dupComp: dupReferencing,
                                    dupTarget: dupRenamed
                                }
                            )
                        )
                    );
                    expect(
                        orderHasDupsAfterUndo,
                        'glyph lifecycle (FG-1): undone duplicate removed from glyphOrder on all 5 windows'
                    ).toEqual(windows.map(() => false));

                    record(
                        `glyph lifecycle (FG-1): L1 redoes duplicateGlyphs(${referencing}, ${renamed})`
                    );
                    const dupRedone = await linkedPage.evaluate(() =>
                        Boolean((window as any).patchSyncEngine.redo())
                    );
                    expect(
                        dupRedone,
                        'glyph lifecycle (FG-1): L1 redid multi-glyph duplicateGlyphs'
                    ).toBe(true);
                    await mainPage.evaluate(async () => {
                        await (
                            window as any
                        ).patchSyncEngine.waitForPendingCloudCommits?.();
                    });
                    await expectPresence(
                        'duplicate redone',
                        [true, true],
                        [dupReferencing, dupRenamed]
                    );
                    snapshot = await checkAll(
                        'glyph lifecycle (FG-1): duplicate redone'
                    );
                    await verifyDuplicateInvariants('redone', snapshot);

                    record(
                        `glyph lifecycle (FG-1): L1 undoes duplicateGlyphs for Phase 2c cleanup`
                    );
                    const dupCleaned = await linkedPage.evaluate(() =>
                        Boolean((window as any).patchSyncEngine.undo())
                    );
                    expect(
                        dupCleaned,
                        'glyph lifecycle (FG-1): L1 cleaned up duplicateGlyphs via undo'
                    ).toBe(true);
                    await mainPage.evaluate(async () => {
                        await (
                            window as any
                        ).patchSyncEngine.waitForPendingCloudCommits?.();
                    });
                    await expectPresence(
                        'duplicate cleaned up',
                        [false, false],
                        [dupReferencing, dupRenamed]
                    );
                    await converge(
                        'glyph lifecycle (FG-1): duplicate cleaned up',
                        90000
                    );
                }
                record(
                    `glyph lifecycle: L2 deletes ${referencing} and ${renamed}`
                );
                await inviteeLinkedPage.evaluate(
                    ({ comp, target }) => {
                        (window as any).currentFontModel.deleteGlyphs([
                            comp,
                            target
                        ]);
                    },
                    { comp: referencing, target: renamed }
                );
                await expectPresence(
                    'deleted',
                    [false, false, false],
                    [added, renamed, referencing]
                );
                // FG-1 (Cycle 61): linked-window multi-glyph deleteGlyphs Undo
                // + Redo across all 5 windows, verifying tombstoned shard
                // resurrection/re-tombstoning, glyphOrder, component/metrics-key
                // font-deps, LTR/RTL kerning, and kerning groups.
                record(
                    `glyph lifecycle (FG-1): L2 undoes deleteGlyphs(${referencing}, ${renamed})`
                );
                const deleteUndone = await inviteeLinkedPage.evaluate(() =>
                    Boolean((window as any).patchSyncEngine.undo())
                );
                expect(
                    deleteUndone,
                    'glyph lifecycle (FG-1): L2 undid multi-glyph deleteGlyphs'
                ).toBe(true);
                await inviteePage.evaluate(async () => {
                    await (
                        window as any
                    ).patchSyncEngine.waitForPendingCloudCommits?.();
                });
                await expectPresence(
                    'delete undone',
                    [false, true, true],
                    [added, renamed, referencing]
                );
                snapshot = await checkAll('glyph lifecycle: delete undone');
                expect(
                    (snapshot.glyphs[renamed] as any)?.[station]?.width,
                    'glyph lifecycle (FG-1): undone delete restored edited width'
                ).toBe(width);
                expect(
                    (snapshot.glyphs[referencing] as any)?.M1?.shapes?.[0]
                        ?.reference,
                    'glyph lifecycle (FG-1): undone delete restored component reference'
                ).toBe(renamed);
                expect(
                    (snapshot.props[referencing] as any)?.rightMetricsKey,
                    'glyph lifecycle (FG-1): undone delete restored rightMetricsKey'
                ).toBe(`=${renamed}`);
                expect(
                    (snapshot.props[referencing] as any)?.layers?.M1?.[4],
                    'glyph lifecycle (FG-1): undone delete restored drawing leftMetricsKey'
                ).toBe(`==${renamed}`);
                expect(
                    snapshot.kerning.M1?.[`${renamed}:o`],
                    'glyph lifecycle (FG-1): undone delete restored LTR kerning pair'
                ).toBe(-25);
                expect(
                    snapshot.kerningRtl.M1?.[`${renamed}:alef-ar`],
                    'glyph lifecycle (FG-1): undone delete restored RTL kerning pair'
                ).toBe(-35);
                expect(
                    snapshot.groups.first?.L ?? [],
                    'glyph lifecycle (FG-1): undone delete restored first kerning group'
                ).toContain(renamed);
                expect(
                    snapshot.groups.second?.BEH ?? [],
                    'glyph lifecycle (FG-1): undone delete restored second kerning group'
                ).toContain(renamed);
                expect(
                    snapshot.deps[referencing]?.[renamed],
                    'glyph lifecycle (FG-1): undone delete restored font-deps'
                ).toBe('both');

                record(
                    `glyph lifecycle (FG-1): L2 redoes deleteGlyphs(${referencing}, ${renamed})`
                );
                const deleteRedone = await inviteeLinkedPage.evaluate(() =>
                    Boolean((window as any).patchSyncEngine.redo())
                );
                expect(
                    deleteRedone,
                    'glyph lifecycle (FG-1): L2 redid multi-glyph deleteGlyphs'
                ).toBe(true);
                await inviteePage.evaluate(async () => {
                    await (
                        window as any
                    ).patchSyncEngine.waitForPendingCloudCommits?.();
                });
                await expectPresence(
                    'delete redone',
                    [false, false, false],
                    [added, renamed, referencing]
                );
                snapshot = await checkAll('glyph lifecycle: delete redone');
                expect(
                    snapshot.deps[referencing],
                    'glyph lifecycle (FG-1): redone delete cleared font-deps'
                ).toBeUndefined();
                expect(
                    snapshot.kerning.M1?.[`${renamed}:o`],
                    'glyph lifecycle (FG-1): redone delete cleared LTR kerning pair'
                ).toBeUndefined();
                expect(
                    snapshot.kerningRtl.M1?.[`${renamed}:alef-ar`],
                    'glyph lifecycle (FG-1): redone delete cleared RTL kerning pair'
                ).toBeUndefined();
                expect(
                    snapshot.groups.first?.L ?? [],
                    'glyph lifecycle (FG-1): redone delete cleared first kerning group'
                ).not.toContain(renamed);
                expect(
                    snapshot.groups.second?.BEH ?? [],
                    'glyph lifecycle (FG-1): redone delete cleared second kerning group'
                ).not.toContain(renamed);

                record(`glyph lifecycle: O2 adds ${renamed} again`);
                await ownerSecondPage.evaluate((name) => {
                    (window as any).currentFontModel.addGlyph(name, 'Base');
                }, renamed);
                await expectPresence('added again', [false, true]);
                snapshot = await checkAll('glyph lifecycle');
                expect(snapshot.deps[referencing]).toBeUndefined();
                expect(snapshot.kerning.M1?.[`${renamed}:o`]).toBeUndefined();
                expect(
                    snapshot.kerningRtl.M1?.[`${renamed}:alef-ar`]
                ).toBeUndefined();
                expect(snapshot.groups.second?.BEH ?? []).not.toContain(
                    renamed
                );

                // FG-1 (Cycle 84): multi-glyph cyclic rename swap
                // (`fuzz.swapA` <-> `fuzz.swapB`) with cross-shard component,
                // metrics-key, and kerning reference rewrites + Undo/Redo
                // across all 5 cloud windows. Exercises async shard arrival
                // where the second shard's stale `prev_name` equals the name
                // just claimed by the first shard (`patch_seeded_glyph_shards`
                // `GLYPH_ID_BY_NAME` guard from Cycle 83/84 `CC-1`).
                {
                    const swapA = 'fuzz.swapA';
                    const swapB = 'fuzz.swapB';
                    const swapRef = 'fuzz.swapRef';
                    record(
                        `glyph lifecycle (FG-1): M adds ${swapA}, ${swapB}, and ${swapRef} for cyclic rename swap`
                    );
                    await mainPage.evaluate(
                        async ({ a, b, ref }) => {
                            const w = window as any;
                            const font = w.currentFontModel;
                            const bridge = w.patchSyncEngine;
                            font.addGlyph(a, 'Base');
                            font.addGlyph(b, 'Base');
                            font.addGlyph(ref, 'Base');
                            bridge.beginTransaction(
                                'Fuzz cyclic swap setup',
                                null,
                                {
                                    compileChangeSource: 'component-property',
                                    compileEditType: null
                                }
                            );
                            try {
                                const glyphA = font.findGlyph(a);
                                for (const drawing of glyphA?.drawings ?? []) {
                                    if (drawing.isBackground) continue;
                                    drawing.width = 410;
                                    const path = drawing.addPath(true);
                                    path.appendNode(40, 0, 'Line', false);
                                    path.appendNode(370, 0, 'Line', false);
                                    path.appendNode(370, 500, 'Line', false);
                                    path.appendNode(40, 500, 'Line', false);
                                }
                                const glyphB = font.findGlyph(b);
                                for (const drawing of glyphB?.drawings ?? []) {
                                    if (drawing.isBackground) continue;
                                    drawing.width = 620;
                                    const path = drawing.addPath(true);
                                    path.appendNode(50, 0, 'Line', false);
                                    path.appendNode(570, 0, 'Line', false);
                                    path.appendNode(570, 640, 'Line', false);
                                    path.appendNode(50, 640, 'Line', false);
                                }
                                const refGlyph = font.findGlyph(ref);
                                for (const drawing of refGlyph?.drawings ??
                                    []) {
                                    if (drawing.isBackground) continue;
                                    drawing.addComponent(a, {
                                        translation: [0, 0],
                                        scale: [1, 1],
                                        rotation: 0,
                                        skew: [0, 0]
                                    });
                                }
                                const refM1 = refGlyph?.findDrawingById?.('M1');
                                if (refM1) {
                                    refM1.leftMetricsKey = `=${a}`;
                                }
                                if (refGlyph) {
                                    refGlyph.rightMetricsKey = `=${a}`;
                                }
                                const m1Station = font.stations.find(
                                    (s: any) => s.id === 'M1'
                                );
                                if (m1Station) {
                                    m1Station.kerning = {
                                        ...m1Station.kerning,
                                        [`${a}:o`]: -19,
                                        [`${b}:o`]: -37
                                    };
                                }
                            } finally {
                                bridge.endTransaction();
                            }
                            await bridge.waitForPendingCloudCommits?.();
                        },
                        { a: swapA, b: swapB, ref: swapRef }
                    );
                    await expectPresence(
                        'cyclic swap setup',
                        [true, true, true],
                        [swapA, swapB, swapRef]
                    );
                    await converge(
                        'glyph lifecycle (FG-1): cyclic swap setup',
                        90000
                    );

                    const assertSwapState = (
                        snap: FuzzSnapshot,
                        swapped: boolean,
                        phaseLabel: string
                    ) => {
                        const refTarget = swapped ? swapB : swapA;
                        const otherTarget = swapped ? swapA : swapB;
                        expect(
                            (snap.glyphs[swapA] as any)?.M1?.width,
                            `${phaseLabel}: ${swapA} M1 width`
                        ).toBe(swapped ? 620 : 410);
                        expect(
                            (snap.glyphs[swapB] as any)?.M1?.width,
                            `${phaseLabel}: ${swapB} M1 width`
                        ).toBe(swapped ? 410 : 620);
                        expect(
                            (snap.glyphs[swapRef] as any)?.M1?.shapes?.[0]
                                ?.reference,
                            `${phaseLabel}: ${swapRef} component reference`
                        ).toBe(refTarget);
                        expect(
                            (snap.props[swapRef] as any)?.rightMetricsKey,
                            `${phaseLabel}: ${swapRef} rightMetricsKey`
                        ).toBe(`=${refTarget}`);
                        expect(
                            (snap.props[swapRef] as any)?.layers?.M1?.[4],
                            `${phaseLabel}: ${swapRef} M1 leftMetricsKey`
                        ).toBe(`==${refTarget}`);
                        expect(
                            snap.kerning.M1?.[`${refTarget}:o`],
                            `${phaseLabel}: kerning ${refTarget}:o`
                        ).toBe(-19);
                        expect(
                            snap.kerning.M1?.[`${otherTarget}:o`],
                            `${phaseLabel}: kerning ${otherTarget}:o`
                        ).toBe(-37);
                        expect(
                            snap.deps[swapRef]?.[refTarget],
                            `${phaseLabel}: font-deps ${swapRef} -> ${refTarget}`
                        ).toBe('both');
                        expect(
                            snap.deps[swapRef]?.[otherTarget],
                            `${phaseLabel}: font-deps ${swapRef} does not keep stale ${otherTarget}`
                        ).toBeUndefined();
                    };

                    record(
                        `glyph lifecycle (FG-1): O2 runs cyclic renameGlyphs(${swapA} <-> ${swapB})`
                    );
                    await ownerSecondPage.evaluate(
                        async ({ a, b }) => {
                            const w = window as any;
                            w.currentFontModel.renameGlyphs(
                                new Map([
                                    [a, b],
                                    [b, a]
                                ])
                            );
                            await w.patchSyncEngine.waitForPendingCloudCommits?.();
                        },
                        { a: swapA, b: swapB }
                    );
                    snapshot = await checkAll(
                        'glyph lifecycle (FG-1): cyclic rename swap'
                    );
                    assertSwapState(snapshot, true, 'cyclic swap');

                    record(
                        `glyph lifecycle (FG-1): O2 undoes cyclic renameGlyphs(${swapA} <-> ${swapB})`
                    );
                    const swapUndone = await ownerSecondPage.evaluate(
                        async () => {
                            const w = window as any;
                            const ok = Boolean(w.patchSyncEngine.undo());
                            await w.patchSyncEngine.waitForPendingCloudCommits?.();
                            return ok;
                        }
                    );
                    expect(
                        swapUndone,
                        'glyph lifecycle (FG-1): O2 undid cyclic rename swap'
                    ).toBe(true);
                    snapshot = await checkAll(
                        'glyph lifecycle (FG-1): cyclic rename swap undone'
                    );
                    assertSwapState(snapshot, false, 'cyclic swap undone');

                    record(
                        `glyph lifecycle (FG-1): O2 redoes cyclic renameGlyphs(${swapA} <-> ${swapB})`
                    );
                    const swapRedone = await ownerSecondPage.evaluate(
                        async () => {
                            const w = window as any;
                            const ok = Boolean(w.patchSyncEngine.redo());
                            await w.patchSyncEngine.waitForPendingCloudCommits?.();
                            return ok;
                        }
                    );
                    expect(
                        swapRedone,
                        'glyph lifecycle (FG-1): O2 redid cyclic rename swap'
                    ).toBe(true);
                    snapshot = await checkAll(
                        'glyph lifecycle (FG-1): cyclic rename swap redone'
                    );
                    assertSwapState(snapshot, true, 'cyclic swap redone');

                    record(
                        `glyph lifecycle (FG-1): M cleans up ${swapRef}, ${swapA}, ${swapB}`
                    );
                    await mainPage.evaluate(
                        async ({ a, b, ref }) => {
                            const w = window as any;
                            w.currentFontModel.deleteGlyphs([ref, a, b]);
                            await w.patchSyncEngine.waitForPendingCloudCommits?.();
                        },
                        { a: swapA, b: swapB, ref: swapRef }
                    );
                    await expectPresence(
                        'cyclic swap cleaned up',
                        [false, false, false],
                        [swapA, swapB, swapRef]
                    );
                    snapshot = await converge(
                        'glyph lifecycle (FG-1): cyclic swap cleaned up',
                        90000
                    );
                    expect(snapshot.deps[swapRef]).toBeUndefined();
                    expect(snapshot.kerning.M1?.[`${swapA}:o`]).toBeUndefined();
                    expect(snapshot.kerning.M1?.[`${swapB}:o`]).toBeUndefined();
                }

                step++;
            }

            // ── Phase 2d: a station is added, edited and removed ─────────
            // Font Info's Add station, which interpolates every glyph's
            // drawing at the new location; another browser edits its
            // metrics; a third window removes it.
            {
                record('station lifecycle: M adds a station at wght 500');
                const stationId = await mainPage.evaluate(async () => {
                    const w = window as any;
                    const gate = w.currentFontModel.getStationTopologyGate?.();
                    if (gate && gate.allowed === false) {
                        throw new Error(
                            `Add station is blocked: ${gate.reason ?? 'no reason'}`
                        );
                    }
                    let station: any;
                    try {
                        station = await w.currentFontModel.addStation(
                            undefined,
                            {
                                location: { wght: 500 },
                                metricTemplateStationId: 'M1'
                            }
                        );
                    } catch (error) {
                        // Which glyphs no longer interpolate, and how each
                        // of their drawings differs.
                        // `p` takes the structure edits: always listed.
                        const report = (w.currentFontModel.glyphs ?? [])
                            .filter(
                                (glyph: any) =>
                                    glyph.name === 'p' ||
                                    glyph.calculateOutlineCompatibility?.()
                                        ?.compatible === false
                            )
                            .map((glyph: any) => {
                                const layers =
                                    (glyph.toJSON?.() ?? glyph.data)?.layers ??
                                    [];
                                return `${glyph.name}:\n${layers
                                    .map(
                                        (layer: any) =>
                                            `  ${layer.id} ${layer.master?.type ?? ''}: ${(
                                                layer.shapes ?? []
                                            )
                                                .map((shape: any) =>
                                                    shape.reference
                                                        ? `[${shape.reference}]`
                                                        : (shape.nodes ?? [])
                                                              .map(
                                                                  (node: any) =>
                                                                      `${String(node.nodetype ?? '').charAt(0)}${node.smooth ? 's' : ''}`
                                                              )
                                                              .join('')
                                                )
                                                .join(' | ')} anchors ${(
                                                layer.anchors ?? []
                                            )
                                                .map(
                                                    (anchor: any) => anchor.name
                                                )
                                                .join(',')}`
                                    )
                                    .join('\n')}`;
                            });
                        throw new Error(
                            `${error instanceof Error ? error.message : String(error)}\np and any glyph the model finds incompatible:\n${report.join('\n')}`
                        );
                    }
                    await w.patchSyncEngine.waitForPendingCloudCommits?.();
                    return (station?.id as string | undefined) ?? null;
                });
                expect(stationId, 'Add station made a station').toBeTruthy();
                snapshot = await checkAll('station lifecycle: added');
                const withoutDrawing = FUZZ_GLYPHS.filter(
                    (name) =>
                        snapshot.glyphs[name] &&
                        !(snapshot.glyphs[name] as any)[stationId!]
                );
                expect(
                    withoutDrawing,
                    'every glyph has a drawing at the new station'
                ).toEqual([]);
                record(
                    'station lifecycle: I edits x-height, zones, and script metrics'
                );
                await inviteePage.evaluate(async (id) => {
                    const w = window as any;
                    const idx = (w.currentFontModel.stations ?? []).findIndex(
                        (item: any) => item.id === id
                    );
                    if (idx < 0) {
                        throw new Error(`Station ${id} not found`);
                    }
                    w.fontInfoManager.commitStationMetricChanges(
                        idx,
                        'Edit station metrics and zones',
                        [
                            { key: 'XHeight', value: 520 },
                            { key: 'XHeight overshoot', value: 16 },
                            { key: 'CapHeight overshoot', value: 18 },
                            { key: 'arabic xHeight', value: 460 }
                        ]
                    );
                    await w.patchSyncEngine.waitForPendingCloudCommits?.();
                }, stationId);
                snapshot = await checkAll('station lifecycle: edited');
                {
                    const editedMetrics = (
                        ((snapshot.font as any).stations ?? []).find(
                            (s: any) => s.id === stationId
                        ) ?? {}
                    ).metrics;
                    expect(editedMetrics?.['XHeight overshoot']).toBe(16);
                    expect(editedMetrics?.['CapHeight overshoot']).toBe(18);
                    expect(editedMetrics?.['arabic xHeight']).toBe(460);
                }
                record('station lifecycle: I removes CapHeight overshoot zone');
                await inviteePage.evaluate(async (id) => {
                    const w = window as any;
                    const idx = (w.currentFontModel.stations ?? []).findIndex(
                        (item: any) => item.id === id
                    );
                    if (idx < 0) {
                        throw new Error(`Station ${id} not found`);
                    }
                    w.fontInfoManager.commitStationMetricChanges(
                        idx,
                        'Remove station overshoot zone',
                        [{ key: 'CapHeight overshoot', value: undefined }]
                    );
                    await w.patchSyncEngine.waitForPendingCloudCommits?.();
                }, stationId);
                snapshot = await checkAll('station lifecycle: zone removed');
                expect(
                    (
                        ((snapshot.font as any).stations ?? []).find(
                            (s: any) => s.id === stationId
                        ) ?? {}
                    ).metrics?.['CapHeight overshoot']
                ).toBeUndefined();
                record('station lifecycle: O2 moves new station to wght 550');
                await ownerSecondPage.evaluate(async (id) => {
                    const w = window as any;
                    const idx = (w.currentFontModel.stations ?? []).findIndex(
                        (item: any) => item.id === id
                    );
                    if (idx < 0) {
                        throw new Error(`Station ${id} not found`);
                    }
                    w.fontInfoManager.commitStationLocationValue(
                        idx,
                        'wght',
                        550
                    );
                    await w.patchSyncEngine.waitForPendingCloudCommits?.();
                }, stationId);
                snapshot = await checkAll('station lifecycle: location');
                expect(
                    ((snapshot.font as any).stations ?? []).find(
                        (s: any) => s.id === stationId
                    )?.location?.wght,
                    'station location updated'
                ).toBe(550);
                record('station lifecycle: M reorders stations');
                const kerningBeforeReorder = JSON.stringify({
                    M1: snapshot.kerning.M1,
                    M2: snapshot.kerning.M2
                });
                const kerningRtlBeforeReorder = JSON.stringify({
                    M1: snapshot.kerningRtl.M1,
                    M2: snapshot.kerningRtl.M2
                });
                const guidesBeforeReorder = JSON.stringify(
                    Object.fromEntries(
                        ((snapshot.font as any).stations ?? [])
                            .filter((s: any) => s.id === 'M1' || s.id === 'M2')
                            .sort((a: any, b: any) =>
                                String(a.id).localeCompare(String(b.id))
                            )
                            .map((s: any) => [s.id, s.guides ?? []])
                    )
                );
                await mainPage.evaluate(async (id) => {
                    const w = window as any;
                    const idx = (w.currentFontModel.stations ?? []).findIndex(
                        (item: any) => item.id === id
                    );
                    if (idx > 0) {
                        w.fontInfoManager.reorderStationsList(idx, 0);
                    }
                    await w.patchSyncEngine.waitForPendingCloudCommits?.();
                }, stationId);
                snapshot = await checkAll('station lifecycle: reordered');
                expect(
                    ((snapshot.font as any).stations ?? [])[0]?.id,
                    'reordered station moved to index 0'
                ).toBe(stationId);
                expect(
                    JSON.stringify({
                        M1: snapshot.kerning.M1,
                        M2: snapshot.kerning.M2
                    }),
                    'kerning stayed attached to station IDs across reorder'
                ).toBe(kerningBeforeReorder);
                expect(
                    JSON.stringify({
                        M1: snapshot.kerningRtl.M1,
                        M2: snapshot.kerningRtl.M2
                    }),
                    'RTL kerning stayed attached to station IDs across reorder'
                ).toBe(kerningRtlBeforeReorder);
                expect(
                    JSON.stringify(
                        Object.fromEntries(
                            ((snapshot.font as any).stations ?? [])
                                .filter(
                                    (s: any) => s.id === 'M1' || s.id === 'M2'
                                )
                                .sort((a: any, b: any) =>
                                    String(a.id).localeCompare(String(b.id))
                                )
                                .map((s: any) => [s.id, s.guides ?? []])
                        )
                    ),
                    'station guides stayed attached to station IDs across reorder'
                ).toBe(guidesBeforeReorder);
                // FG-1 (Cycle 72): concurrent Rust WASM batch
                // `reinterpolateDrawings()` (`reinterpolate_master_layers_yjs`)
                // on O2 vs disjoint remote `format_specific` edit on
                // `idieresis/Mid`'s component shape on I.
                {
                    const m1OWidth = Number(
                        (snapshot.glyphs.o as any)?.M1?.width
                    );
                    const m2OWidth = Number(
                        (snapshot.glyphs.o as any)?.M2?.width
                    );
                    const wghtT =
                        (550 - FUZZ_STATIONS[0].wght) /
                        (FUZZ_STATIONS[1].wght - FUZZ_STATIONS[0].wght);
                    const expectedOMidWidth =
                        m1OWidth + (m2OWidth - m1OWidth) * wghtT;
                    const oMidWidthBefore = Number(
                        (snapshot.glyphs.o as any)?.[stationId!]?.width
                    );
                    const markerKey = 'com.counterpunch.fuzz.reinterpMarker';
                    const markerValue = `kept-${SEED}`;
                    record(
                        'station lifecycle (FG-1): concurrent O2 reinterpolateDrawings (wght 550) vs I idieresis/Mid component format_specific edit'
                    );
                    let targetCompId: string | null = null;
                    await inviteeContext.setOffline(true);
                    try {
                        const [, inviteeResult] = await Promise.all([
                            ownerSecondPage.evaluate(async (id) => {
                                const w = window as any;
                                const station = (
                                    w.currentFontModel.stations ?? []
                                ).find((s: any) => s.id === id);
                                if (!station) {
                                    throw new Error(
                                        `Station ${id} not found on O2`
                                    );
                                }
                                await station.reinterpolateDrawings();
                                await w.patchSyncEngine.waitForPendingCloudCommits?.();
                            }, stationId),
                            inviteePage.evaluate(
                                ({ id, key, val }) => {
                                    const w = window as any;
                                    const glyph =
                                        w.currentFontModel.findGlyph(
                                            'idieresis'
                                        );
                                    const drawing =
                                        glyph?.findDrawingById?.(id);
                                    const firstShape = (
                                        drawing?.shapes ?? []
                                    ).find((s: any) => s?.isComponent?.());
                                    const comp = firstShape?.asComponent?.();
                                    if (!drawing || !comp) {
                                        throw new Error(
                                            `idieresis/${id} component not found on I`
                                        );
                                    }
                                    const compId =
                                        (comp.id as string | undefined) ??
                                        (comp.toJSON?.()?.id as
                                            string | undefined) ??
                                        null;
                                    w.patchSyncEngine.beginTransaction(
                                        'FG-1 concurrent component format_specific edit',
                                        null,
                                        {
                                            compileChangeSource: 'outline-edit',
                                            compileEditType: null
                                        }
                                    );
                                    try {
                                        comp.format_specific = {
                                            ...(comp.format_specific ?? {}),
                                            [key]: val
                                        };
                                    } finally {
                                        w.patchSyncEngine.endTransaction();
                                    }
                                    return { compId };
                                },
                                {
                                    id: stationId!,
                                    key: markerKey,
                                    val: markerValue
                                }
                            )
                        ]);
                        targetCompId = inviteeResult.compId;
                    } finally {
                        await inviteeContext.setOffline(false);
                    }
                    expect(
                        targetCompId,
                        'station lifecycle (FG-1): resolved idieresis/Mid component id on I'
                    ).toBeTruthy();
                    await waitForCloudLiveIdle(inviteePage, 120000);
                    snapshot = await checkAll(
                        'station lifecycle (FG-1): concurrent reinterpolateDrawings + remote edit',
                        { convergeTimeout: 180000 }
                    );
                    const oMidWidthAfter = Number(
                        (snapshot.glyphs.o as any)?.[stationId!]?.width
                    );
                    expect(
                        Math.abs(oMidWidthAfter - expectedOMidWidth),
                        `station lifecycle (FG-1): o/Mid width (${oMidWidthAfter}) matches wght 550 interpolated value (${expectedOMidWidth})`
                    ).toBeLessThanOrEqual(1);
                    if (Math.abs(oMidWidthBefore - expectedOMidWidth) >= 2) {
                        expect(
                            oMidWidthAfter,
                            'station lifecycle (FG-1): o/Mid width changed from stale pre-move wght 500 value'
                        ).not.toBe(oMidWidthBefore);
                    }
                    const reinterpChecks = await Promise.all(
                        windows.map(async (w) => ({
                            window: w.name,
                            ...(await w.page.evaluate(
                                ({ id, compId, key }) => {
                                    const json = (
                                        window as any
                                    ).patchSyncEngine?.getFontJsonSnapshot?.();
                                    const glyphs: any[] = json?.glyphs ?? [];
                                    const idieresis = glyphs.find(
                                        (g) => g?.name === 'idieresis'
                                    );
                                    const idieresisLayer = (
                                        idieresis?.layers ?? []
                                    ).find((l: any) => l?.id === id);
                                    const comp = (
                                        idieresisLayer?.shapes ?? []
                                    ).find(
                                        (s: any) =>
                                            s?.reference && s?.id === compId
                                    );
                                    const badTuples: string[] = [];
                                    let checkedComponents = 0;
                                    for (const g of glyphs) {
                                        const layer = (g?.layers ?? []).find(
                                            (l: any) => l?.id === id
                                        );
                                        if (!layer) continue;
                                        for (const shape of layer.shapes ??
                                            []) {
                                            if (!shape?.reference) continue;
                                            checkedComponents += 1;
                                            const tr = shape.transform;
                                            if (!tr) continue;
                                            for (const tupleKey of [
                                                'translation',
                                                'scale',
                                                'skew'
                                            ] as const) {
                                                const v = tr[tupleKey];
                                                if (
                                                    v !== undefined &&
                                                    (!Array.isArray(v) ||
                                                        v.length !== 2)
                                                ) {
                                                    badTuples.push(
                                                        `${g.name}/${id}/${shape.id}.${tupleKey}=${JSON.stringify(v)}`
                                                    );
                                                }
                                            }
                                        }
                                    }
                                    return {
                                        marker:
                                            comp?.format_specific?.[key] ??
                                            null,
                                        checkedComponents,
                                        badTuples
                                    };
                                },
                                {
                                    id: stationId!,
                                    compId: targetCompId!,
                                    key: markerKey
                                }
                            ))
                        }))
                    );
                    for (const check of reinterpChecks) {
                        expect(
                            check.marker,
                            `station lifecycle (FG-1): ${check.window} preserved concurrent I format_specific marker on idieresis/Mid component`
                        ).toBe(markerValue);
                        expect(
                            check.checkedComponents,
                            `station lifecycle (FG-1): ${check.window} inspected component shapes on Mid`
                        ).toBeGreaterThan(0);
                        expect(
                            check.badTuples,
                            `station lifecycle (FG-1): ${check.window} has exact arity-2 component transform tuples on Mid`
                        ).toEqual([]);
                    }
                }
                // FG-1 (Cycle 87 / CC-1): seed LTR + RTL kerning on the
                // temporary station before removeStationsByIds so removal,
                // Undo, and Redo exercise Room Layout 2 kerning:* shard
                // cleanup and history-entry kerning hydration across all 5
                // cloud windows.
                const midLtrPair = 'o:a';
                const midLtrVal = -37;
                const midRtlPair = 'beh-ar:alef-ar';
                const midRtlVal = -29;
                record(
                    'station lifecycle (FG-1): O2 seeds LTR + RTL kerning on Mid before removal'
                );
                await ownerSecondPage.evaluate(
                    async ({ id, ltrPair, ltrVal, rtlPair, rtlVal }) => {
                        const w = window as any;
                        const font = w.currentFontModel;
                        const bridge = w.patchSyncEngine;
                        bridge.beginTransaction(
                            'Seed Mid station kerning',
                            null,
                            {
                                compileChangeSource: 'keyboard-kerning-value',
                                compileEditType: 'kerning-value'
                            }
                        );
                        try {
                            const station = (font.stations ?? []).find(
                                (s: any) => s.id === id
                            );
                            if (!station) {
                                throw new Error(`Station ${id} not found`);
                            }
                            station.kerning = {
                                ...(station.kerning ?? {}),
                                [ltrPair]: ltrVal
                            };
                            station.kerning_rtl = {
                                ...(station.kerning_rtl ?? {}),
                                [rtlPair]: rtlVal
                            };
                        } finally {
                            bridge.endTransaction();
                        }
                        await bridge.waitForPendingCloudCommits?.();
                    },
                    {
                        id: stationId,
                        ltrPair: midLtrPair,
                        ltrVal: midLtrVal,
                        rtlPair: midRtlPair,
                        rtlVal: midRtlVal
                    }
                );
                snapshot = await checkAll(
                    'station lifecycle (FG-1): kerning seeded on Mid'
                );
                expect(
                    snapshot.kerning[stationId!]?.[midLtrPair],
                    'station lifecycle (FG-1): Mid LTR kerning converged across all 5 windows'
                ).toBe(midLtrVal);
                expect(
                    snapshot.kerningRtl[stationId!]?.[midRtlPair],
                    'station lifecycle (FG-1): Mid RTL kerning converged across all 5 windows'
                ).toBe(midRtlVal);

                record('station lifecycle: O2 removes it');
                await ownerSecondPage.evaluate(async (id) => {
                    const w = window as any;
                    await w.currentFontModel.removeStationsByIds([id]);
                    await w.patchSyncEngine.waitForPendingCloudCommits?.();
                }, stationId);
                snapshot = await checkAll('station lifecycle: removed');
                expect(
                    ((snapshot.font as any).stations ?? []).map(
                        (station: any) => station.id
                    ),
                    'only the fixture stations are left'
                ).toEqual(FUZZ_STATIONS.map((station) => station.id));
                expect(
                    snapshot.kerning[stationId!],
                    'station lifecycle (FG-1): removeStationsByIds cleared Mid LTR kerning'
                ).toBeUndefined();
                expect(
                    snapshot.kerningRtl[stationId!],
                    'station lifecycle (FG-1): removeStationsByIds cleared Mid RTL kerning'
                ).toBeUndefined();
                for (const [page, winName] of [
                    [mainPage, 'M'],
                    [inviteePage, 'I']
                ] as const) {
                    const shardCheck = await inspectLayout2KerningShards(page, [
                        stationId!
                    ]);
                    expect(
                        shardCheck.hasLayout2,
                        `station lifecycle (FG-1, ${winName}): Room Layout 2 active`
                    ).toBe(true);
                    expect(
                        shardCheck.leakedCoreMasters,
                        `station lifecycle (FG-1, ${winName}): font-core masters stripped kerning keys after removeStationsByIds`
                    ).toEqual([]);
                    expect(
                        shardCheck.shardKeysByStation[stationId!],
                        `station lifecycle (FG-1, ${winName}): zero orphaned Mid keys in kerning:* shards after removeStationsByIds`
                    ).toEqual([]);
                }
                // FG-1 (Cycle 60): multi-document removeStationsByIds undo + redo
                // across all 5 cloud windows (font-core + all glyph shards).
                record('station lifecycle: O2 undoes station removal');
                const undoneStationRemoval = await ownerSecondPage.evaluate(
                    async () => {
                        const w = window as any;
                        const ok = Boolean(
                            w.patchSyncEngine.undo(
                                undefined,
                                undefined,
                                undefined,
                                'font'
                            )
                        );
                        if (ok) {
                            await w.patchSyncEngine.waitForPendingCloudCommits?.();
                        }
                        return ok;
                    }
                );
                expect(
                    undoneStationRemoval,
                    'station lifecycle (FG-1): O2 undid removeStationsByIds on font surface'
                ).toBe(true);
                snapshot = await checkAll('station lifecycle: removal undone');
                {
                    const restoredStations =
                        (snapshot.font as any).stations ?? [];
                    const restored = restoredStations[0];
                    expect(
                        restored?.id,
                        'station lifecycle (FG-1): undone removal restored station at index 0'
                    ).toBe(stationId);
                    expect(
                        restored?.location?.wght,
                        'station lifecycle (FG-1): undone removal restored wght 550'
                    ).toBe(550);
                    expect(
                        restored?.metrics?.['XHeight overshoot'],
                        'station lifecycle (FG-1): undone removal restored XHeight overshoot 16'
                    ).toBe(16);
                    expect(
                        restored?.metrics?.['arabic xHeight'],
                        'station lifecycle (FG-1): undone removal restored arabic xHeight 460'
                    ).toBe(460);
                    expect(
                        restored?.metrics?.['CapHeight overshoot'],
                        'station lifecycle (FG-1): undone removal kept CapHeight overshoot deleted'
                    ).toBeUndefined();
                    expect(
                        snapshot.kerning[stationId!]?.[midLtrPair],
                        'station lifecycle (FG-1): undone removeStationsByIds restored Mid LTR kerning from Layout 2 shards'
                    ).toBe(midLtrVal);
                    expect(
                        snapshot.kerningRtl[stationId!]?.[midRtlPair],
                        'station lifecycle (FG-1): undone removeStationsByIds restored Mid RTL kerning from Layout 2 shards'
                    ).toBe(midRtlVal);
                    const missingAfterUndo = FUZZ_GLYPHS.filter(
                        (name) =>
                            snapshot.glyphs[name] &&
                            !(snapshot.glyphs[name] as any)[stationId!]
                    );
                    expect(
                        missingAfterUndo,
                        'station lifecycle (FG-1): every glyph restored its drawing at the undone station'
                    ).toEqual([]);
                }
                record('station lifecycle: O2 redoes station removal');
                const redoOutcome = await ownerSecondPage.evaluate(
                    async (id) => {
                        const w = window as any;
                        const canRedoFont = Boolean(
                            w.patchSyncEngine.canRedo?.(
                                undefined,
                                undefined,
                                undefined,
                                'font'
                            )
                        );
                        let blockedProblem: {
                            kind?: string;
                            reason?: string;
                            historyAction?: string;
                            historyItemId?: string;
                        } | null = null;
                        const unsubscribe =
                            w.patchSyncEngine.onHistoryReplayProblem?.(
                                (problem: any) => {
                                    blockedProblem = {
                                        kind: problem?.kind,
                                        reason: problem?.reason,
                                        historyAction: problem?.historyAction,
                                        historyItemId: problem?.historyItemId
                                    };
                                }
                            );
                        let redone: unknown;
                        try {
                            redone = w.patchSyncEngine.redo(
                                undefined,
                                undefined,
                                undefined,
                                'font'
                            );
                        } finally {
                            unsubscribe?.();
                        }
                        if (redone) {
                            await w.patchSyncEngine.waitForPendingCloudCommits?.();
                            return {
                                mode: 'redo' as const,
                                canRedoFont,
                                blockedProblem,
                                intactBeforeCleanup: null
                            };
                        }
                        // FH-162 (mirrors FH-159): a collaborator cascade
                        // repair (e.g. M settling a restored drawing) can
                        // legitimately block O2's author-only redo; `canRedo`
                        // stays `true` so redo announces `HistoryReplayProblem`
                        // (`collaborator-edit`) and leaves the station intact
                        // before manual cleanup.
                        const font = w.currentFontModel;
                        const intactBeforeCleanup = {
                            hasStation: (font?.stations ?? []).some(
                                (s: any) => s.id === id
                            )
                        };
                        await font.removeStationsByIds?.([id]);
                        await w.patchSyncEngine.waitForPendingCloudCommits?.();
                        return {
                            mode: 'collaborator-blocked-removed' as const,
                            canRedoFont,
                            blockedProblem,
                            intactBeforeCleanup
                        };
                    },
                    stationId
                );
                if (redoOutcome.mode === 'collaborator-blocked-removed') {
                    expect(
                        redoOutcome.canRedoFont,
                        'station lifecycle (FG-1 / FH-162): canRedo(font) stays true for collaborator-blocked station-topology item so redo announces HistoryReplayProblem'
                    ).toBe(true);
                    expect(
                        redoOutcome.blockedProblem,
                        'station lifecycle (FG-1 / FH-162): refused redo announced collaborator-edit HistoryReplayProblem'
                    ).toMatchObject({
                        kind: 'blocked',
                        reason: 'collaborator-edit',
                        historyAction: 'redo'
                    });
                    expect(
                        redoOutcome.intactBeforeCleanup,
                        'station lifecycle (FG-1 / FH-162): refused redo left station intact before manual cleanup'
                    ).toEqual({ hasStation: true });
                }
                snapshot = await checkAll(
                    redoOutcome.mode === 'redo'
                        ? 'station lifecycle: removal redone'
                        : 'station lifecycle: removed after collaborator-blocked redo'
                );
                expect(
                    ((snapshot.font as any).stations ?? []).map(
                        (station: any) => station.id
                    ),
                    'station lifecycle (FG-1): redone removal left only the fixture stations'
                ).toEqual(FUZZ_STATIONS.map((station) => station.id));
                {
                    // FH-163: check master bindings in `snapshot.props[name].layers`
                    // (`[masterType, masterId, ...]`) so any layer still bound to
                    // `stationId` fails, while a promoted former free drawing
                    // legitimately restored to `FreeFloating` (reusing `layer.id === stationId`
                    // with `masterId === null`) is allowed.
                    const lingeringAfterRedo = FUZZ_GLYPHS.filter((name) => {
                        if (!snapshot.glyphs[name]) {
                            return false;
                        }
                        const layerMeta = ((snapshot.props[name] as any)
                            ?.layers ?? {}) as Record<string, unknown[]>;
                        const boundToRemovedStation = Object.values(
                            layerMeta
                        ).some((meta) => meta?.[1] === stationId);
                        if (boundToRemovedStation) {
                            return true;
                        }
                        if ((snapshot.glyphs[name] as any)[stationId!]) {
                            return (
                                layerMeta[stationId!]?.[0] !== 'FreeFloating'
                            );
                        }
                        return false;
                    });
                    expect(
                        lingeringAfterRedo,
                        'station lifecycle (FG-1 / FH-163): no glyph retained a drawing bound to the re-removed station (only restored FreeFloating drawings may reuse its layer id)'
                    ).toEqual([]);
                    expect(
                        snapshot.kerning[stationId!],
                        'station lifecycle (FG-1): redone removeStationsByIds cleared Mid LTR kerning'
                    ).toBeUndefined();
                    expect(
                        snapshot.kerningRtl[stationId!],
                        'station lifecycle (FG-1): redone removeStationsByIds cleared Mid RTL kerning'
                    ).toBeUndefined();
                    for (const [page, winName] of [
                        [mainPage, 'M'],
                        [inviteePage, 'I']
                    ] as const) {
                        const shardCheck = await inspectLayout2KerningShards(
                            page,
                            [stationId!]
                        );
                        expect(
                            shardCheck.leakedCoreMasters,
                            `station lifecycle (FG-1, ${winName}): font-core masters stripped kerning keys after redo`
                        ).toEqual([]);
                        expect(
                            shardCheck.shardKeysByStation[stationId!],
                            `station lifecycle (FG-1, ${winName}): zero orphaned Mid keys in kerning:* shards after redo`
                        ).toEqual([]);
                    }
                }
            }

            // ── Phase 2e: 5 windows edit the same glyph concurrently ─────
            // Five orthogonal mutations on `p` (two different nodes on M1,
            // an anchor on M1, M2 width, and a drawing guide on M1) must all
            // merge without clobbering or late child-map creation.
            {
                const pM1Before = (snapshot.glyphs[P] as any)?.M1;
                const pM2Before = (snapshot.glyphs[P] as any)?.M2;
                const firstContourIdx = contoursOf(P)[0];
                const firstNodes =
                    firstContourIdx !== undefined
                        ? (pM1Before?.shapes?.[firstContourIdx]?.nodes ?? [])
                        : [];
                if (firstContourIdx !== undefined && firstNodes.length >= 3) {
                    const node0Before = [...firstNodes[0]];
                    const node2Before = [...firstNodes[2]];
                    const widthM2Before = pM2Before.width;
                    const pProps = (snapshot.props[P] ?? {}) as any;
                    const pHasMetricsKey = Boolean(
                        pProps.leftMetricsKey ||
                        pProps.rightMetricsKey ||
                        pProps.layers?.M2?.[4] ||
                        pProps.layers?.M2?.[5]
                    );
                    const pHasM1LeftKey = Boolean(
                        pProps.leftMetricsKey || pProps.layers?.M1?.[4]
                    );
                    const m1Node0Dx = pHasM1LeftKey ? 0 : 7;
                    const m1Node2Dx = pHasM1LeftKey ? 0 : -5;
                    const m2Node0Before = [
                        ...(pM2Before?.shapes?.[firstContourIdx]?.nodes?.[0] ??
                            [])
                    ];
                    const l1Edit: FuzzEdit = pHasMetricsKey
                        ? {
                              kind: 'outline',
                              glyph: P,
                              master: 'M2',
                              shape: firstContourIdx,
                              node: 0,
                              dx: 0,
                              dy: 13
                          }
                        : { kind: 'width', glyph: P, master: 'M2', dw: 13 };
                    const pAnchors: string[] = (pM1Before?.anchors ?? []).map(
                        (a: any) => a[0]
                    );
                    const anchorEditForO2: FuzzEdit = pAnchors.length
                        ? {
                              kind: 'anchor',
                              glyph: P,
                              master: 'M1',
                              anchor: pAnchors[0],
                              dx: 13,
                              dy: -7
                          }
                        : {
                              kind: 'anchor-add',
                              glyph: P,
                              master: 'M1',
                              name: 'center',
                              x: 155,
                              y: 255
                          };
                    const plan: Array<[FuzzWindow, FuzzEdit]> = [
                        [
                            windows[0],
                            {
                                kind: 'outline',
                                glyph: P,
                                master: 'M1',
                                shape: firstContourIdx,
                                node: 0,
                                dx: m1Node0Dx,
                                dy: 3
                            }
                        ],
                        [
                            windows[3],
                            {
                                kind: 'outline',
                                glyph: P,
                                master: 'M1',
                                shape: firstContourIdx,
                                node: 2,
                                dx: m1Node2Dx,
                                dy: 9
                            }
                        ],
                        [windows[2], anchorEditForO2],
                        [windows[1], l1Edit],
                        [
                            windows[4],
                            {
                                kind: 'guide',
                                scope: 'drawing',
                                glyph: P,
                                master: 'M1',
                                op: 'add',
                                index: 0,
                                name: 'concurrent',
                                x: 123,
                                y: 456,
                                angle: 0
                            }
                        ]
                    ];
                    for (const [win, edit] of plan) {
                        record(
                            `same glyph burst: ${win.name} ${describeFuzzEdit(edit)}`
                        );
                    }
                    await paintTiles();
                    await Promise.all(
                        plan.map(([win, edit]) => applyFuzzEdit(win.page, edit))
                    );
                    snapshot = await checkAll('same glyph concurrent burst');
                    const pM1After = (snapshot.glyphs[P] as any).M1;
                    const pM2After = (snapshot.glyphs[P] as any).M2;
                    expect(
                        pM1After.shapes[firstContourIdx].nodes[0].slice(0, 2),
                        'same glyph burst: M node 0 survived'
                    ).toEqual([node0Before[0] + m1Node0Dx, node0Before[1] + 3]);
                    expect(
                        pM1After.shapes[firstContourIdx].nodes[2].slice(0, 2),
                        'same glyph burst: I node 2 survived'
                    ).toEqual([node2Before[0] + m1Node2Dx, node2Before[1] + 9]);
                    if (pHasMetricsKey) {
                        expect(
                            pM2After.shapes[firstContourIdx].nodes[0].slice(
                                0,
                                2
                            ),
                            'same glyph burst: L1 M2 node 0 survived'
                        ).toEqual([m2Node0Before[0], m2Node0Before[1] + 13]);
                    } else {
                        expect(
                            pM2After.width,
                            'same glyph burst: L1 M2 width survived'
                        ).toBe(widthM2Before + 13);
                    }
                    expect(
                        (pM1After.guides ?? []).some(
                            (g: any) =>
                                g[0] === 'concurrent' &&
                                g[1] === 123 &&
                                g[2] === 456
                        ),
                        'same glyph burst: L2 guide survived'
                    ).toBe(true);
                    step++;
                }
            }

            // ── Phase 2e-undo: concurrent author-only undo vs remote edit ─
            // M makes a vertical node move on p/M1 node 0, then undoes it
            // concurrently with I moving p/M1 node 2 vertically. Author-only
            // undo must revert M's node 0 while preserving I's node 2.
            {
                const pContour = contoursOf(P)[0];
                const pNodesBefore =
                    pContour !== undefined
                        ? ((snapshot.glyphs[P] as any)?.M1?.shapes?.[pContour]
                              ?.nodes ?? [])
                        : [];
                if (pContour !== undefined && pNodesBefore.length >= 3) {
                    const n0YBefore = pNodesBefore[0][1];
                    const n2YBefore = pNodesBefore[2][1];
                    record(
                        `concurrent undo setup: M moves ${P}/M1 node 0 by (0, 11)`
                    );
                    await applyFuzzEdit(mainPage, {
                        kind: 'outline',
                        glyph: P,
                        master: 'M1',
                        shape: pContour,
                        node: 0,
                        dx: 0,
                        dy: 11
                    });
                    await converge('before concurrent undo', 90000);
                    record(
                        `concurrent undo: M undo ${P}/M1 while I moves ${P}/M1 node 2 by (0, -9)`
                    );
                    await paintTiles();
                    await Promise.all([
                        applyFuzzEdit(mainPage, {
                            kind: 'undo',
                            glyph: P,
                            master: 'M1'
                        }),
                        applyFuzzEdit(inviteePage, {
                            kind: 'outline',
                            glyph: P,
                            master: 'M1',
                            shape: pContour,
                            node: 2,
                            dx: 0,
                            dy: -9
                        })
                    ]);
                    snapshot = await checkAll('concurrent author-only undo');
                    const pNodesAfter = (snapshot.glyphs[P] as any).M1.shapes[
                        pContour
                    ].nodes;
                    expect(
                        pNodesAfter[0][1],
                        'concurrent undo: M node 0 Y reverted'
                    ).toBe(n0YBefore);
                    expect(
                        pNodesAfter[2][1],
                        'concurrent undo: I node 2 Y preserved'
                    ).toBe(n2YBefore - 9);
                    step++;
                }

                // FG-1 (Cycle 74 / PM-325): author-only undo + redo of an
                // origin horizontal outline edit after a collaborator adds a
                // drawing-level right metrics key (`==o`) on that same origin
                // drawing must recompute the origin drawing's active metrics
                // key on both undo and redo across all 5 windows and compiled
                // binaries. Target unkeyed `beh-ar` (FH-79 / FH-137).
                const behGlyph = 'beh-ar';
                const behContours = contoursOf(behGlyph);
                let behTargetContour = -1;
                let behTargetNode = -1;
                let behMaxX = -Infinity;
                for (const ci of behContours) {
                    const nodes: any[] =
                        (snapshot.glyphs[behGlyph] as any)?.M1?.shapes?.[ci]
                            ?.nodes ?? [];
                    for (let ni = 0; ni < nodes.length; ni++) {
                        if (
                            typeof nodes[ni]?.[0] === 'number' &&
                            nodes[ni][0] > behMaxX
                        ) {
                            behMaxX = nodes[ni][0];
                            behTargetContour = ci;
                            behTargetNode = ni;
                        }
                    }
                }
                if (behTargetContour >= 0 && behTargetNode >= 0) {
                    const behXBefore = (snapshot.glyphs[behGlyph] as any).M1
                        .shapes[behTargetContour].nodes[behTargetNode][0];
                    let metricsKeySet = false;
                    try {
                        record(
                            `concurrent undo (FG-1 / PM-325): M moves ${behGlyph}/M1 contour ${behTargetContour} node ${behTargetNode} by (19, 0)`
                        );
                        await applyFuzzEdit(mainPage, {
                            kind: 'outline',
                            glyph: behGlyph,
                            master: 'M1',
                            shape: behTargetContour,
                            node: behTargetNode,
                            dx: 19,
                            dy: 0
                        });
                        await converge(
                            'before FG-1 collaborator metrics-key set',
                            90000
                        );
                        record(
                            `concurrent undo (FG-1 / PM-325): O2 sets drawing right metrics key ==o on ${behGlyph}/M1`
                        );
                        await applyFuzzEdit(ownerSecondPage, {
                            kind: 'metrics-key',
                            glyph: behGlyph,
                            master: 'M1',
                            side: 'right',
                            scope: 'drawing',
                            value: '==o'
                        });
                        metricsKeySet = true;
                        snapshot = await converge(
                            'after FG-1 collaborator metrics-key set',
                            90000
                        );
                        expect(
                            metricsKeyMismatches(snapshot),
                            'FG-1 (PM-325): metrics keys settled after collaborator set ==o'
                        ).toEqual([]);
                        const widthAfterKey = (snapshot.glyphs[behGlyph] as any)
                            .M1.width;

                        record(
                            `concurrent undo (FG-1 / PM-325): M author-only undo on ${behGlyph}/M1 while ==o is active`
                        );
                        await paintTiles();
                        await applyFuzzEdit(mainPage, {
                            kind: 'undo',
                            glyph: behGlyph,
                            master: 'M1'
                        });
                        snapshot = await checkAll(
                            'Phase 2e-undo (FG-1): metrics-key origin undo'
                        );
                        expect(
                            (snapshot.glyphs[behGlyph] as any).M1.shapes[
                                behTargetContour
                            ].nodes[behTargetNode][0],
                            'FG-1 (PM-325): M node X reverted on author-only undo'
                        ).toBe(behXBefore);
                        expect(
                            (snapshot.glyphs[behGlyph] as any).M1.width,
                            'FG-1 (PM-325): origin width recomputed for active ==o on undo'
                        ).not.toBe(widthAfterKey);

                        record(
                            `concurrent undo (FG-1 / PM-325): M redo on ${behGlyph}/M1 while ==o is active`
                        );
                        await paintTiles();
                        await applyFuzzEdit(mainPage, {
                            kind: 'redo',
                            glyph: behGlyph,
                            master: 'M1'
                        });
                        snapshot = await checkAll(
                            'Phase 2e-undo (FG-1): metrics-key origin redo'
                        );
                        expect(
                            (snapshot.glyphs[behGlyph] as any).M1.shapes[
                                behTargetContour
                            ].nodes[behTargetNode][0],
                            'FG-1 (PM-325): M node X restored on redo'
                        ).toBe(behXBefore + 19);
                        expect(
                            (snapshot.glyphs[behGlyph] as any).M1.width,
                            'FG-1 (PM-325): origin width recomputed for active ==o on redo'
                        ).toBe(widthAfterKey);
                    } finally {
                        if (metricsKeySet) {
                            await applyFuzzEdit(ownerSecondPage, {
                                kind: 'metrics-key',
                                glyph: behGlyph,
                                master: 'M1',
                                side: 'right',
                                scope: 'drawing',
                                value: null
                            });
                            snapshot = await converge(
                                'after FG-1 metrics-key cleanup',
                                90000
                            );
                        }
                    }
                    step++;
                }
            }

            // ── Phase 2e-gc-gap (FG-1 / CT-277): 3-writer GC-gap __sync.revision capture ─
            // Sort the 3 independent direct-cloud windows (M, O2, I) by their
            // live Y.Doc clientID on `p` ascending -> [wLow, wMid, wHigh].
            // Hold wLow offline while it edits `p`, then let wMid edit `p` and
            // wHigh overwrite wMid (turning u_mid into a GC'd ContentDeleted
            // item directly to the left of u_high on both wMid and wHigh).
            // When wLow reconnects, u_low integrates behind the ContentDeleted
            // gap; wMid and wHigh must still capture wLow's losing
            // __sync.revision token instead of pinning _glyphRevisionsAwaitingFetch.
            {
                const pDocId = await mainPage.evaluate(
                    (name) =>
                        (
                            window as any
                        ).patchSyncEngine?.glyphDocumentIdForName?.(name) ??
                        null,
                    P
                );
                const pGlyphId =
                    typeof pDocId === 'string' && pDocId.startsWith('glyph:')
                        ? pDocId.slice('glyph:'.length)
                        : null;
                expect(
                    pGlyphId,
                    'Phase 2e-gc-gap (FG-1): resolved glyphId for p'
                ).toBeTruthy();
                if (pDocId && pGlyphId) {
                    const directPeers = [
                        { win: windows[0], context: ownerContext },
                        { win: windows[2], context: ownerSecondContext },
                        { win: windows[3], context: inviteeContext }
                    ];
                    const peersWithClientId = await Promise.all(
                        directPeers.map(async (peer) => {
                            const clientId = await peer.win.page.evaluate(
                                (glyphId) => {
                                    const bridge = (window as any)
                                        .patchSyncEngine;
                                    const shard =
                                        bridge?._glyphShards?.get?.(glyphId);
                                    const doc =
                                        shard?.kind === 'live'
                                            ? shard.doc
                                            : bridge?._wakeGlyphDoc?.(glyphId);
                                    return typeof doc?.clientID === 'number'
                                        ? doc.clientID
                                        : null;
                                },
                                pGlyphId
                            );
                            return { ...peer, clientId };
                        })
                    );
                    for (const peer of peersWithClientId) {
                        expect(
                            typeof peer.clientId,
                            `Phase 2e-gc-gap (FG-1): ${peer.win.name} has live clientID on ${P}`
                        ).toBe('number');
                    }
                    peersWithClientId.sort(
                        (a, b) => (a.clientId ?? 0) - (b.clientId ?? 0)
                    );
                    const [wLow, wMid, wHigh] = peersWithClientId;
                    const readSyncRev = (page: Page) =>
                        page.evaluate(
                            (glyphId) =>
                                (
                                    window as any
                                ).patchSyncEngine?._readGlyphSyncRevision?.(
                                    glyphId
                                ) ?? null,
                            pGlyphId
                        );
                    record(
                        `GC-gap revision burst (FG-1 / CT-277): wLow=${wLow.win.name}(${wLow.clientId}), wMid=${wMid.win.name}(${wMid.clientId}), wHigh=${wHigh.win.name}(${wHigh.clientId})`
                    );
                    let lowRev: string | null = null;
                    await wLow.context.setOffline(true);
                    try {
                        await applyFuzzEdit(
                            wLow.win.page,
                            {
                                kind: 'guide',
                                scope: 'drawing',
                                glyph: P,
                                master: 'M1',
                                op: 'add',
                                index: 0,
                                name: 'gc-gap-low',
                                x: 111,
                                y: 211,
                                angle: 0
                            },
                            { awaitCloud: false, skipOpen: true }
                        );
                        lowRev = await wLow.win.page.evaluate((glyphId) => {
                            const bridge = (window as any).patchSyncEngine;
                            bridge?._cloudHold?.flushAll?.();
                            return (
                                bridge?._readGlyphSyncRevision?.(glyphId) ??
                                null
                            );
                        }, pGlyphId);
                        expect(
                            lowRev,
                            'Phase 2e-gc-gap (FG-1): wLow produced __sync.revision'
                        ).toBeTruthy();

                        await applyFuzzEdit(
                            wMid.win.page,
                            {
                                kind: 'guide',
                                scope: 'drawing',
                                glyph: P,
                                master: 'M1',
                                op: 'add',
                                index: 0,
                                name: 'gc-gap-mid',
                                x: 222,
                                y: 322,
                                angle: 0
                            },
                            { skipOpen: true }
                        );
                        const midRev = await readSyncRev(wMid.win.page);
                        expect(
                            midRev,
                            'Phase 2e-gc-gap (FG-1): wMid produced distinct __sync.revision'
                        ).toBeTruthy();
                        expect(midRev).not.toBe(lowRev);

                        await expect
                            .poll(() => readSyncRev(wHigh.win.page), {
                                timeout: 30000,
                                intervals: [50, 100, 200],
                                message:
                                    'Phase 2e-gc-gap (FG-1): wHigh received u_mid before writing u_high'
                            })
                            .toBe(midRev);

                        await applyFuzzEdit(
                            wHigh.win.page,
                            {
                                kind: 'guide',
                                scope: 'drawing',
                                glyph: P,
                                master: 'M1',
                                op: 'add',
                                index: 0,
                                name: 'gc-gap-high',
                                x: 333,
                                y: 433,
                                angle: 0
                            },
                            { skipOpen: true }
                        );
                        const highRev = await readSyncRev(wHigh.win.page);
                        expect(
                            highRev,
                            'Phase 2e-gc-gap (FG-1): wHigh produced distinct __sync.revision'
                        ).toBeTruthy();
                        expect(highRev).not.toBe(midRev);

                        await expect
                            .poll(() => readSyncRev(wMid.win.page), {
                                timeout: 30000,
                                intervals: [50, 100, 200],
                                message:
                                    'Phase 2e-gc-gap (FG-1): wMid received u_high (GC-ing u_mid)'
                            })
                            .toBe(highRev);
                    } finally {
                        await wLow.context.setOffline(false);
                        record(
                            `GC-gap revision burst (FG-1 / CT-277): ${wLow.win.name} back online`
                        );
                    }
                    await waitForCloudLiveIdle(wLow.win.page, 120000);
                    snapshot = await checkAll(
                        'after 3-writer GC-gap revision burst (FG-1 / CT-277)',
                        { convergeTimeout: 180000 }
                    );
                    for (const peer of [wMid, wHigh]) {
                        const peerState = await peer.win.page.evaluate(
                            ({ docId, rev }) => {
                                const bridge = (window as any).patchSyncEngine;
                                return {
                                    hasLowRev:
                                        bridge?.glyphHasCatchUpRevision?.(
                                            docId,
                                            rev
                                        ) === true,
                                    awaitingSize:
                                        bridge?._glyphRevisionsAwaitingFetch
                                            ?.size ?? 0
                                };
                            },
                            { docId: pDocId, rev: lowRev as string }
                        );
                        expect(
                            peerState,
                            `Phase 2e-gc-gap (FG-1 / CT-277): ${peer.win.name} captured losing revision ${lowRev} across GC gap`
                        ).toEqual({ hasLowRev: true, awaitingSize: 0 });
                    }
                    const pGuides: any[] =
                        (snapshot.glyphs[P] as any)?.M1?.guides ?? [];
                    for (const [name, x, y] of [
                        ['gc-gap-low', 111, 211],
                        ['gc-gap-mid', 222, 322],
                        ['gc-gap-high', 333, 433]
                    ] as const) {
                        expect(
                            pGuides.some(
                                (g: any) =>
                                    g[0] === name && g[1] === x && g[2] === y
                            ),
                            `Phase 2e-gc-gap (FG-1): guide ${name} survived across all 5 windows`
                        ).toBe(true);
                    }
                    step++;
                }
            }

            // ── Phase 2f: asymmetric travel delays & jitter concurrent burst ─
            // O2 runs behind 250 ms CDP RTT and I has 120–380 ms seeded HTTP
            // jitter on /live and /shards/ while M and L1 stay at local RTT.
            {
                const o2Cdp =
                    await ownerSecondContext.newCDPSession(ownerSecondPage);
                let jitterActive = true;
                const isBenignRouteError = (err: unknown) => {
                    const msg =
                        err instanceof Error ? err.message : String(err);
                    return /Route is already handled|Target page, context or browser has been closed|Request is already handled/i.test(
                        msg
                    );
                };
                const jitterHandler = async (route: any) => {
                    try {
                        const url = route.request().url();
                        if (
                            jitterActive &&
                            url.includes('/room/') &&
                            (url.includes('/live') || url.includes('/shards/'))
                        ) {
                            const jitterMs = 120 + Math.floor(random() * 260);
                            await new Promise<void>((resolve) =>
                                setTimeout(resolve, jitterMs)
                            );
                        }
                        await route.fallback();
                    } catch (err) {
                        if (!isBenignRouteError(err)) {
                            throw err;
                        }
                    }
                };
                try {
                    await o2Cdp.send('Network.enable');
                    await o2Cdp.send('Network.emulateNetworkConditions', {
                        offline: false,
                        latency: 250,
                        downloadThroughput: -1,
                        uploadThroughput: -1
                    });
                    await inviteePage.route('**/room/**', jitterHandler);
                    for (let round = 0; round < 2; round++) {
                        const delayedPlan: Array<[FuzzWindow, FuzzEdit]> = [
                            [windows[0], outlineEdit('a')],
                            [windows[1], widthEdit('l')],
                            [windows[2], outlineEdit(P)],
                            [windows[3], anchorEdit('a')],
                            [windows[4], kernEdit()]
                        ];
                        for (const [win, edit] of delayedPlan) {
                            record(
                                `asymmetric RTT round ${round}: ${win.name} ${describeFuzzEdit(edit)}`
                            );
                        }
                        await Promise.all(
                            delayedPlan.map(([win, edit]) =>
                                applyFuzzEdit(win.page, edit, {
                                    awaitCloud: false
                                })
                            )
                        );
                    }
                } finally {
                    jitterActive = false;
                    await o2Cdp
                        .send('Network.emulateNetworkConditions', {
                            offline: false,
                            latency: 0,
                            downloadThroughput: -1,
                            uploadThroughput: -1
                        })
                        .catch(() => {});
                    await o2Cdp.detach().catch(() => {});
                    await inviteePage
                        .unroute('**/room/**', jitterHandler)
                        .catch(() => {});
                }
                snapshot = await checkAll('after asymmetric RTT burst', {
                    convergeTimeout: 180000
                });
                step++;
            }

            // ── Phase 3: the second browser goes offline and catches up ──
            // Deep divergent queue: O2 queues overlapping & structural edits
            // plus local undo/redo offline while M, I and L2 edit overlapping
            // glyphs and composites online.
            {
                const pContour = contoursOf(P)[0];
                const pNodesBefore =
                    pContour !== undefined
                        ? ((snapshot.glyphs[P] as any)?.M1?.shapes?.[pContour]
                              ?.nodes ?? [])
                        : [];
                const canCheckP =
                    pContour !== undefined && pNodesBefore.length >= 3;
                const pN0YBefore = canCheckP ? pNodesBefore[0][1] : 0;
                const pN2YBefore = canCheckP ? pNodesBefore[2][1] : 0;
                const pPropsBefore = (snapshot.props[P] ?? {}) as any;
                const pDependsOnO = Boolean(
                    snapshot.deps?.o?.[P] ||
                    pPropsBefore.leftMetricsKey ||
                    pPropsBefore.rightMetricsKey ||
                    pPropsBefore.layers?.M1?.[4] ||
                    pPropsBefore.layers?.M1?.[5]
                );
                record('O2 offline (deep divergent queue)');
                await ownerSecondContext.setOffline(true);
                try {
                    const offlineEdits: FuzzEdit[] = [
                        ...(canCheckP
                            ? [
                                  {
                                      kind: 'outline' as const,
                                      glyph: P,
                                      master: 'M1' as const,
                                      shape: pContour,
                                      node: 0,
                                      dx: 0,
                                      dy: 7
                                  }
                              ]
                            : []),
                        outlineEdit('o'),
                        { kind: 'undo', glyph: 'o', master: 'M1' },
                        { kind: 'redo', glyph: 'o', master: 'M1' },
                        anchorEdit('o'),
                        anchorEdit('a'),
                        featureEdit()
                    ];
                    for (const edit of offlineEdits) {
                        record(`offline: O2 ${describeFuzzEdit(edit)}`);
                        await applyFuzzEdit(ownerSecondPage, edit, {
                            awaitCloud: false
                        });
                    }
                    const onlineEdits: Array<[Page, string, FuzzEdit]> = [
                        ...(canCheckP
                            ? [
                                  [
                                      mainPage,
                                      'M',
                                      {
                                          kind: 'outline' as const,
                                          glyph: P,
                                          master: 'M1' as const,
                                          shape: pContour,
                                          node: 2,
                                          dx: 0,
                                          dy: -5
                                      }
                                  ] as [Page, string, FuzzEdit]
                              ]
                            : []),
                        [mainPage, 'M', widthEdit('l')],
                        [inviteePage, 'I', kernEdit()],
                        [inviteeLinkedPage, 'L2', anchorEdit('a')]
                    ];
                    for (const [page, name, edit] of onlineEdits) {
                        record(
                            `while O2 is offline: ${name} ${describeFuzzEdit(edit)}`
                        );
                        await applyFuzzEdit(page, edit);
                    }
                } finally {
                    await ownerSecondContext.setOffline(false);
                    record('O2 online');
                }
                snapshot = await checkAll('after O2 reconnects', {
                    convergeTimeout: 180000
                });
                const o2PendingAfter = await ownerSecondPage.evaluate(
                    () =>
                        (window as any).cloudPlugin?._liveSession
                            ?.pendingSyncCount ?? 0
                );
                expect(
                    o2PendingAfter,
                    'deep offline queue: O2 WAL drained cleanly'
                ).toBe(0);
                if (canCheckP) {
                    const pNodesAfter = (snapshot.glyphs[P] as any).M1.shapes[
                        pContour
                    ].nodes;
                    expect(
                        pNodesAfter[0][1],
                        'deep offline queue: O2 node 0 Y survived'
                    ).toBe(pN0YBefore + 7);
                    if (pDependsOnO) {
                        // When p has a metrics key or dependency on o, O2's
                        // offline o outline/undo/redo cascades a horizontal
                        // shift across all nodes of p/M1, creating a genuine
                        // LWW race on node 2 against M's online -5 move.
                        expect(
                            [pN2YBefore - 5, pN2YBefore],
                            'deep offline queue: M node 2 Y settled on one of the two LWW values'
                        ).toContain(pNodesAfter[2][1]);
                    } else {
                        expect(
                            pNodesAfter[2][1],
                            'deep offline queue: M node 2 Y survived'
                        ).toBe(pN2YBefore - 5);
                    }
                }
            }

            // ── Phase 3-undo: offline undo of a pre-offline edit vs remote edit ─
            // O2 moves p/M1 node 0 vertically online, converges, goes offline,
            // and undoes that pre-offline edit while M moves p/M1 node 2
            // vertically online; on reconnect O2's undo must revert node 0
            // while preserving M's concurrent node 2 edit.
            {
                const pContour = contoursOf(P)[0];
                const pNodesBefore =
                    pContour !== undefined
                        ? ((snapshot.glyphs[P] as any)?.M1?.shapes?.[pContour]
                              ?.nodes ?? [])
                        : [];
                if (pContour !== undefined && pNodesBefore.length >= 3) {
                    const n0YBefore = pNodesBefore[0][1];
                    const n2YBefore = pNodesBefore[2][1];
                    record(
                        `offline undo setup: O2 moves ${P}/M1 node 0 by (0, 11) online`
                    );
                    await applyFuzzEdit(ownerSecondPage, {
                        kind: 'outline',
                        glyph: P,
                        master: 'M1',
                        shape: pContour,
                        node: 0,
                        dx: 0,
                        dy: 11
                    });
                    await converge('before offline undo', 90000);
                    record('offline undo: O2 offline');
                    await ownerSecondContext.setOffline(true);
                    try {
                        record(
                            `offline undo: O2 undoes pre-offline ${P}/M1 edit`
                        );
                        await applyFuzzEdit(
                            ownerSecondPage,
                            { kind: 'undo', glyph: P, master: 'M1' },
                            { awaitCloud: false }
                        );
                        record(
                            `while O2 offline: M moves ${P}/M1 node 2 by (0, -7)`
                        );
                        await applyFuzzEdit(mainPage, {
                            kind: 'outline',
                            glyph: P,
                            master: 'M1',
                            shape: pContour,
                            node: 2,
                            dx: 0,
                            dy: -7
                        });
                    } finally {
                        await ownerSecondContext.setOffline(false);
                        record('offline undo: O2 online');
                    }
                    snapshot = await checkAll('after offline undo reconnect', {
                        convergeTimeout: 180000
                    });
                    const o2PendingUndo = await ownerSecondPage.evaluate(
                        () =>
                            (window as any).cloudPlugin?._liveSession
                                ?.pendingSyncCount ?? 0
                    );
                    expect(
                        o2PendingUndo,
                        'offline undo: O2 WAL drained cleanly'
                    ).toBe(0);
                    const pNodesAfter = (snapshot.glyphs[P] as any).M1.shapes[
                        pContour
                    ].nodes;
                    expect(
                        pNodesAfter[0][1],
                        'offline undo: O2 pre-offline node 0 Y reverted'
                    ).toBe(n0YBefore);
                    expect(
                        pNodesAfter[2][1],
                        'offline undo: M concurrent node 2 Y survived'
                    ).toBe(n2YBefore - 7);
                    step++;
                }
            }

            // ── Phase 3b: the network drops while an edit is on its way ──
            {
                const station = pick(FUZZ_STATIONS).id;
                const pair = pick(FUZZ_KERN_PAIRS);
                const value = delta(8) * 10 + 3;
                record(
                    `network cut: O2 sets ${pair}/${station} ${value}, then goes offline`
                );
                await applyFuzzEdit(
                    ownerSecondPage,
                    { kind: 'kern', master: station, pair, value },
                    { awaitCloud: false }
                );
                await ownerSecondContext.setOffline(true);
                try {
                    const whileCut = [outlineEdit('l'), unicodeEdit()];
                    for (const edit of whileCut) {
                        record(`network cut: O2 ${describeFuzzEdit(edit)}`);
                        await applyFuzzEdit(ownerSecondPage, edit, {
                            awaitCloud: false
                        });
                    }
                } finally {
                    await ownerSecondContext.setOffline(false);
                    record('network cut: O2 online');
                }
                snapshot = await checkAll('after a network cut mid-send', {
                    convergeTimeout: 180000
                });
                expect(
                    snapshot.kerning[station]?.[pair],
                    'network cut: the edit on its way survived'
                ).toBe(value);
                step++;
            }

            // ── Phase 3b-ws: mid-flight WebSocket drop while online ──────
            // Closes O2's room sockets while navigator.onLine stays true,
            // verifying reconnect, waitForGlyphAndDepsDurability and zero loss.
            {
                const station = pick(FUZZ_STATIONS).id;
                const pair = pick(FUZZ_KERN_PAIRS);
                const value = delta(8) * 10 + 5;
                const pContour = contoursOf(P)[0];
                const pNodesBefore =
                    pContour !== undefined
                        ? ((snapshot.glyphs[P] as any)?.M1?.shapes?.[pContour]
                              ?.nodes ?? [])
                        : [];
                const canCheckP =
                    pContour !== undefined && pNodesBefore.length >= 3;
                const pN2YBefore = canCheckP ? pNodesBefore[2][1] : 0;
                record(
                    `mid-flight WS drop: O2 sets ${pair}/${station} ${value} and closes sockets while online`
                );
                await applyFuzzEdit(
                    ownerSecondPage,
                    { kind: 'kern', master: station, pair, value },
                    { awaitCloud: false }
                );
                await applyFuzzEdit(ownerSecondPage, outlineEdit('l'), {
                    awaitCloud: false
                });
                const closedSockets = await ownerSecondPage.evaluate(() => {
                    const session = (window as any).cloudPlugin?._liveSession;
                    const states: Map<string, any> | undefined =
                        session?._transportStates;
                    let closed = 0;
                    if (states) {
                        for (const [docId, st] of states) {
                            const adapter =
                                st &&
                                (st.kind === 'socket' ||
                                    st.kind === 'draining' ||
                                    st.kind === 'connecting')
                                    ? st.adapter
                                    : null;
                            if (
                                (docId === 'font-core' ||
                                    docId.startsWith('glyph:')) &&
                                adapter?._ws &&
                                adapter._ws.readyState === WebSocket.OPEN
                            ) {
                                adapter._ws.close(4000, 'fuzz-drop');
                                closed += 1;
                            }
                        }
                    }
                    return closed;
                });
                expect(
                    closedSockets,
                    'mid-flight WS drop: closed at least one open socket on O2'
                ).toBeGreaterThan(0);
                if (canCheckP) {
                    record(
                        `mid-flight WS drop: M moves ${P}/M1 node 2 by (0, 7)`
                    );
                    await applyFuzzEdit(mainPage, {
                        kind: 'outline',
                        glyph: P,
                        master: 'M1',
                        shape: pContour,
                        node: 2,
                        dx: 0,
                        dy: 7
                    });
                }
                await waitForCloudLiveIdle(ownerSecondPage, 120000);
                const durability = await ownerSecondPage.evaluate(async () => {
                    const session = (window as any).cloudPlugin?._liveSession;
                    return (
                        (await session?.waitForGlyphAndDepsDurability?.()) ?? {
                            durable: true,
                            pendingCount: 0
                        }
                    );
                });
                expect(
                    durability.durable,
                    'mid-flight WS drop: O2 durability settled after reconnect'
                ).toBe(true);
                snapshot = await checkAll('after mid-flight WS drop', {
                    convergeTimeout: 180000
                });
                expect(
                    snapshot.kerning[station]?.[pair],
                    'mid-flight WS drop: O2 kerning edit survived'
                ).toBe(value);
                if (canCheckP) {
                    expect(
                        (snapshot.glyphs[P] as any).M1.shapes[pContour]
                            .nodes[2][1],
                        'mid-flight WS drop: M node 2 Y survived'
                    ).toBe(pN2YBefore + 7);
                }
                step++;
            }

            // ── Phase 3b-rebaseline: WS rebaseline-required + 4008 close mid-burst ─
            // Exercises server-initiated `rebaseline-required` on font-core
            // (`_canSkipBootstrapOnReconnect = false`, R2 bootstrap + outbox
            // requeue) and `4008` (`stale-access`) forced credential refresh
            // while edits are in-flight.
            {
                const station = pick(FUZZ_STATIONS).id;
                const pair = pick(FUZZ_KERN_PAIRS);
                const value = delta(8) * 10 + 9;
                const pContour = contoursOf(P)[0];
                const pNodesBefore =
                    pContour !== undefined
                        ? ((snapshot.glyphs[P] as any)?.M1?.shapes?.[pContour]
                              ?.nodes ?? [])
                        : [];
                const canCheckP =
                    pContour !== undefined && pNodesBefore.length >= 3;
                const pN2YBefore = canCheckP ? pNodesBefore[2][1] : 0;
                record(
                    `WS rebaseline/4008: O2 sets ${pair}/${station} ${value}, triggers rebaseline-required + 4008 + transient room-token 503 + reconnect /state 503`
                );
                let o2Token503Left = 1;
                let o2ReconnectState503Left = 1;
                const isBenignRebaseRouteError = (err: unknown) => {
                    const msg =
                        err instanceof Error ? err.message : String(err);
                    return /Route is already handled|Target page, context or browser has been closed|Request is already handled/i.test(
                        msg
                    );
                };
                const o2Token503Handler = async (route: any) => {
                    try {
                        if (
                            route.request().method() !== 'OPTIONS' &&
                            o2Token503Left > 0
                        ) {
                            o2Token503Left -= 1;
                            await route.fulfill({
                                status: 503,
                                contentType: 'application/json',
                                body: JSON.stringify({
                                    error: 'transient room-token outage'
                                })
                            });
                            return;
                        }
                        await route.fallback();
                    } catch (err) {
                        if (!isBenignRebaseRouteError(err)) {
                            throw err;
                        }
                    }
                };
                const o2ReconnectState503Handler = async (route: any) => {
                    try {
                        if (
                            route.request().method() === 'GET' &&
                            o2ReconnectState503Left > 0
                        ) {
                            o2ReconnectState503Left -= 1;
                            await route.fulfill({
                                status: 503,
                                contentType: 'application/json',
                                body: JSON.stringify({
                                    code: 'tail_full',
                                    retryable: true
                                })
                            });
                            return;
                        }
                        await route.fallback();
                    } catch (err) {
                        if (!isBenignRebaseRouteError(err)) {
                            throw err;
                        }
                    }
                };
                let wsRebaselineSnapshot: FuzzSnapshot;
                try {
                    await ownerSecondPage.route(
                        '**/api/cloud/assets/*/room-token*',
                        o2Token503Handler
                    );
                    await ownerSecondPage.route(
                        '**/state*',
                        o2ReconnectState503Handler
                    );
                    await applyFuzzEdit(
                        ownerSecondPage,
                        { kind: 'kern', master: station, pair, value },
                        { awaitCloud: false }
                    );
                    await applyFuzzEdit(ownerSecondPage, outlineEdit('l'), {
                        awaitCloud: false
                    });
                    const triggered = await ownerSecondPage.evaluate(() => {
                        const session = (window as any).cloudPlugin
                            ?._liveSession;
                        const states: Map<string, any> | undefined =
                            session?._transportStates;
                        const adapters = new Map<string, any>();
                        if (states) {
                            for (const [docId, st] of states) {
                                if (
                                    (st?.kind === 'socket' ||
                                        st?.kind === 'draining' ||
                                        st?.kind === 'connecting') &&
                                    st.adapter
                                ) {
                                    adapters.set(docId, st.adapter);
                                }
                            }
                        }
                        let rebaselined = 0;
                        let nonCoreRebaselined = 0;
                        let staleClosed = 0;
                        let staleClosedDocId: string | null = null;
                        let livenessTriggered = 0;
                        let ackTimeoutTriggered = 0;
                        if (adapters) {
                            const core = adapters.get('font-core');
                            if (core?._handleMessage) {
                                core._handleMessage(
                                    JSON.stringify({
                                        type: 'rebaseline-required'
                                    })
                                );
                                rebaselined += 1;
                            }
                            for (const [docId, adapter] of adapters) {
                                if (
                                    (docId.startsWith('kerning:') ||
                                        docId === 'features') &&
                                    adapter?._handleMessage &&
                                    adapter?._ws?.readyState === WebSocket.OPEN
                                ) {
                                    adapter._handleMessage(
                                        JSON.stringify({
                                            type: 'rebaseline-required'
                                        })
                                    );
                                    nonCoreRebaselined += 1;
                                    break;
                                }
                            }
                            let glyphAdapterCount = 0;
                            for (const [docId, adapter] of adapters) {
                                if (
                                    !docId.startsWith('glyph:') ||
                                    adapter?._ws?.readyState !== WebSocket.OPEN
                                ) {
                                    continue;
                                }
                                if (
                                    glyphAdapterCount === 0 &&
                                    adapter?._handleMessage
                                ) {
                                    adapter._handleMessage(
                                        JSON.stringify({
                                            type: 'rebaseline-required'
                                        })
                                    );
                                    nonCoreRebaselined += 1;
                                } else if (glyphAdapterCount === 1) {
                                    if (
                                        adapter._directConnection &&
                                        session?._token
                                    ) {
                                        adapter._directConnection.token =
                                            session._token;
                                    }
                                    adapter._ws.close(4008, 'stale-access');
                                    staleClosed += 1;
                                    staleClosedDocId = docId;
                                } else if (
                                    glyphAdapterCount === 2 &&
                                    typeof adapter._checkLiveness === 'function'
                                ) {
                                    const prevInbound =
                                        adapter._lastInboundMessageAt;
                                    try {
                                        adapter._lastInboundMessageAt =
                                            Date.now() - 10 * 60 * 1000;
                                        adapter._checkLiveness();
                                        livenessTriggered += 1;
                                    } finally {
                                        if (
                                            adapter._lastInboundMessageAt <
                                            prevInbound
                                        ) {
                                            adapter._lastInboundMessageAt =
                                                prevInbound;
                                        }
                                    }
                                } else if (
                                    glyphAdapterCount === 3 &&
                                    typeof adapter._handleOutboundAckTimeout ===
                                        'function'
                                ) {
                                    const ackMap =
                                        adapter._outboundInFlightAcks;
                                    const pendingSeq = ackMap
                                        ?.keys?.()
                                        ?.next?.().value;
                                    if (typeof pendingSeq === 'number') {
                                        const entry = ackMap.get(pendingSeq);
                                        const prevSentAt = entry?.sentAt;
                                        try {
                                            if (entry) {
                                                entry.sentAt =
                                                    Date.now() - 10 * 60 * 1000;
                                            }
                                            adapter._handleOutboundAckTimeout(
                                                pendingSeq
                                            );
                                            ackTimeoutTriggered += 1;
                                        } finally {
                                            if (
                                                typeof prevSentAt ===
                                                    'number' &&
                                                ackMap.has(pendingSeq)
                                            ) {
                                                const cur =
                                                    ackMap.get(pendingSeq);
                                                if (cur) {
                                                    cur.sentAt = prevSentAt;
                                                }
                                            }
                                        }
                                    }
                                    break;
                                }
                                glyphAdapterCount += 1;
                            }
                            if (staleClosed === 0) {
                                for (const [docId, adapter] of adapters) {
                                    if (
                                        (docId === 'font-deps' ||
                                            docId.startsWith('catalog:') ||
                                            docId.startsWith('kerning:')) &&
                                        adapter?._ws?.readyState ===
                                            WebSocket.OPEN
                                    ) {
                                        if (
                                            adapter._directConnection &&
                                            session?._token
                                        ) {
                                            adapter._directConnection.token =
                                                session._token;
                                        }
                                        adapter._ws.close(4008, 'stale-access');
                                        staleClosed += 1;
                                        staleClosedDocId = docId;
                                        break;
                                    }
                                }
                            }
                        }
                        return {
                            rebaselined,
                            nonCoreRebaselined,
                            staleClosed,
                            staleClosedDocId,
                            livenessTriggered,
                            ackTimeoutTriggered
                        };
                    });
                    expect(
                        triggered.rebaselined,
                        'WS rebaseline: triggered rebaseline-required on font-core'
                    ).toBeGreaterThan(0);
                    expect(
                        triggered.nonCoreRebaselined,
                        'WS rebaseline: triggered rebaseline-required on layout/glyph adapter'
                    ).toBeGreaterThan(0);
                    expect(
                        triggered.staleClosed,
                        'WS rebaseline/4008: triggered 4008 stale-access close on an open adapter'
                    ).toBeGreaterThan(0);
                    if (canCheckP) {
                        record(
                            `WS rebaseline/4008: M moves ${P}/M1 node 2 by (0, 5)`
                        );
                        await applyFuzzEdit(mainPage, {
                            kind: 'outline',
                            glyph: P,
                            master: 'M1',
                            shape: pContour,
                            node: 2,
                            dx: 0,
                            dy: 5
                        });
                    }
                    await waitForCloudLiveIdle(ownerSecondPage, 120000);
                    wsRebaselineSnapshot = await converge(
                        'after WS rebaseline-required & 4008',
                        180000
                    );
                    // Wait for the 4008-closed adapter's reconnect timer to
                    // fire `/room-token` (hitting our 1-shot 503) and return to
                    // `live` BEFORE `finally` unroutes `o2Token503Handler`.
                    await expect
                        .poll(() => o2Token503Left, {
                            timeout: 15000,
                            intervals: [25, 50, 100, 150],
                            message:
                                'WS rebaseline/4008: transient room-token 503 fault fired'
                        })
                        .toBe(0);
                    if (triggered.staleClosedDocId) {
                        await expect
                            .poll(
                                () =>
                                    ownerSecondPage.evaluate((docId) => {
                                        const st = (
                                            window as any
                                        ).cloudPlugin?._liveSession?.getGlyphTransportState?.(
                                            docId
                                        );
                                        const adapter =
                                            st &&
                                            (st.kind === 'socket' ||
                                                st.kind === 'draining' ||
                                                st.kind === 'connecting')
                                                ? st.adapter
                                                : null;
                                        return (
                                            adapter?.connectionLifecycleState
                                                ?.kind ?? null
                                        );
                                    }, triggered.staleClosedDocId),
                                {
                                    timeout: 15000,
                                    intervals: [25, 50, 100, 150],
                                    message: `WS rebaseline/4008: ${triggered.staleClosedDocId} returned to live after 4008 + room-token 503`
                                }
                            )
                            .toBe('live');
                    }
                } finally {
                    await ownerSecondPage
                        .unroute(
                            '**/api/cloud/assets/*/room-token*',
                            o2Token503Handler
                        )
                        .catch(() => {});
                    await ownerSecondPage
                        .unroute('**/state*', o2ReconnectState503Handler)
                        .catch(() => {});
                }
                expect(
                    o2ReconnectState503Left,
                    'WS rebaseline: reconnect /state 503 fault actually fired and recovered'
                ).toBe(0);
                expect(
                    o2Token503Left,
                    'WS rebaseline/4008: transient room-token 503 fault actually fired and recovered'
                ).toBe(0);
                snapshot = await checkAll(
                    'after WS rebaseline-required & 4008',
                    { convergedSnapshot: wsRebaselineSnapshot }
                );
                expect(
                    snapshot.kerning[station]?.[pair],
                    'WS rebaseline/4008: O2 kerning edit survived'
                ).toBe(value);
                if (canCheckP) {
                    expect(
                        (snapshot.glyphs[P] as any).M1.shapes[pContour]
                            .nodes[2][1],
                        'WS rebaseline/4008: M node 2 Y survived'
                    ).toBe(pN2YBefore + 5);
                }
                step++;
            }

            // ── Phase 3b-ws-transient: WS tail_full + validator_unavailable ─
            // Exercises CloudAdapter._holdOutboundTransient (tail_full hold &
            // in-place resend) and server-busy (validator_unavailable reconnect
            // & ordered resend) while edits are in-flight.
            {
                const station = pick(FUZZ_STATIONS).id;
                const pair = pick(FUZZ_KERN_PAIRS);
                const value = delta(8) * 10 + 11;
                const pContour = contoursOf(P)[0];
                const pNodesBefore =
                    pContour !== undefined
                        ? ((snapshot.glyphs[P] as any)?.M1?.shapes?.[pContour]
                              ?.nodes ?? [])
                        : [];
                const canCheckP =
                    pContour !== undefined && pNodesBefore.length >= 3;
                const pN2YBefore = canCheckP ? pNodesBefore[2][1] : 0;
                record(
                    `WS transient: O2 sets ${pair}/${station} ${value}, triggers tail_full + validator_unavailable`
                );
                await applyFuzzEdit(
                    ownerSecondPage,
                    { kind: 'kern', master: station, pair, value },
                    { awaitCloud: false }
                );
                await applyFuzzEdit(ownerSecondPage, outlineEdit('l'), {
                    awaitCloud: false
                });
                const injected = await ownerSecondPage.evaluate(() => {
                    const session = (window as any).cloudPlugin?._liveSession;
                    const states: Map<string, any> | undefined =
                        session?._transportStates;
                    const adapters = new Map<string, any>();
                    if (states) {
                        for (const [docId, st] of states) {
                            if (
                                (st?.kind === 'socket' ||
                                    st?.kind === 'draining' ||
                                    st?.kind === 'connecting') &&
                                st.adapter
                            ) {
                                adapters.set(docId, st.adapter);
                            }
                        }
                    }
                    let tailFull = 0;
                    let serverBusy = 0;
                    if (adapters) {
                        const core = adapters.get('font-core');
                        if (core?._handleMessage) {
                            core._handleMessage(
                                JSON.stringify({
                                    type: 'error',
                                    code: 'tail_full',
                                    retryable: true,
                                    seq: core._seq ?? null,
                                    message: 'tail_full'
                                })
                            );
                            tailFull += 1;
                        }
                        for (const [docId, adapter] of adapters) {
                            if (
                                docId.startsWith('glyph:') &&
                                adapter?._handleMessage &&
                                adapter?._ws?.readyState === WebSocket.OPEN
                            ) {
                                adapter._handleMessage(
                                    JSON.stringify({
                                        type: 'error',
                                        code: 'validator_unavailable',
                                        message: 'validator_unavailable'
                                    })
                                );
                                serverBusy += 1;
                                break;
                            }
                        }
                    }
                    return { tailFull, serverBusy };
                });
                expect(
                    injected.tailFull,
                    'WS transient: triggered tail_full hold on font-core'
                ).toBeGreaterThan(0);
                if (canCheckP) {
                    record(`WS transient: M moves ${P}/M1 node 2 by (0, -5)`);
                    await applyFuzzEdit(mainPage, {
                        kind: 'outline',
                        glyph: P,
                        master: 'M1',
                        shape: pContour,
                        node: 2,
                        dx: 0,
                        dy: -5
                    });
                }
                await waitForCloudLiveIdle(ownerSecondPage, 120000);
                snapshot = await checkAll(
                    'after WS tail_full & validator_unavailable',
                    { convergeTimeout: 180000 }
                );
                const o2PendingTransient = await ownerSecondPage.evaluate(
                    () =>
                        (window as any).cloudPlugin?._liveSession
                            ?.pendingSyncCount ?? 0
                );
                expect(
                    o2PendingTransient,
                    'WS transient: O2 WAL drained cleanly'
                ).toBe(0);
                expect(
                    snapshot.kerning[station]?.[pair],
                    'WS transient: O2 kerning edit survived'
                ).toBe(value);
                if (canCheckP) {
                    expect(
                        (snapshot.glyphs[P] as any).M1.shapes[pContour]
                            .nodes[2][1],
                        'WS transient: M node 2 Y survived'
                    ).toBe(pN2YBefore - 5);
                }
                step++;
            }

            // ── Phase 3b-parted: multipart large-update split + geometry + deletions + mid-part tail_full ─
            // Commits two >1 MiB Yjs updates on a scratch glyph (`fuzz.parted`)
            // on O2 so `planOutboundParts` splits each across 2+ room
            // transactions: (1) adding 40 closed contours + 600 format_specific
            // keys (splitting geometryTopology/nodePositionsById/shapeDataById
            // across parts so HTTP `/live` catch-up on peers must merge tail
            // rows atomically), injecting a transient `tail_full` during send,
            // and (2) deleting 20 contours + 300 format_specific keys while
            // adding 10 contours + 600 new keys (exercising DeleteSet in the
            // final part). Verifies 5-window convergence, then deletes cleanly.
            {
                const partedGlyph = `${FUZZ_NEW_GLYPH_PREFIX}parted`;
                record(
                    `multipart split: O2 adds ${partedGlyph} and commits >1 MiB geometry + format_specific payload`
                );
                await applyFuzzEdit(windows[2].page, {
                    kind: 'glyph-add',
                    master: 'M1',
                    name: partedGlyph
                });
                await converge('after adding fuzz.parted', 90000);
                // Activate fuzz.parted (unencoded, not in FUZZ_TEXT) as both O2's
                // and M's active editor glyph so both open live glyph WebSockets:
                // O2 enters `sending-parted` (with mid-part `tail_full` retry +
                // mid-part WS drop & resume), while M holds O2's leading part in
                // `_partedInbound` and commits a concurrent edit (FG-1).
                const activateLiveParted = async (page: Page) => {
                    await page.evaluate((name) => {
                        const w = window as any;
                        const editor = w.glyphCanvas?.outlineEditor;
                        if (editor) {
                            editor.active = true;
                            editor.currentGlyphName = name;
                        }
                        // Pin `getActiveEditorGlyphName` while fuzz.parted is
                        // active so an intermediate compile/re-render (which
                        // can clear `outlineEditor.active` for an unencoded
                        // glyph outside FUZZ_TEXT) does not gracefully drain
                        // the live socket mid-FG-1.
                        if (
                            w.fontManager &&
                            !w.__fuzzOrigGetActiveEditorGlyphName
                        ) {
                            w.__fuzzOrigGetActiveEditorGlyphName =
                                w.fontManager.getActiveEditorGlyphName.bind(
                                    w.fontManager
                                );
                            w.fontManager.getActiveEditorGlyphName = () => name;
                        }
                        w.fontManager?.notifyActiveEditorGlyphRoom?.();
                    }, partedGlyph);
                    await page.waitForFunction(
                        (name) => {
                            const w = window as any;
                            const docId =
                                w.patchSyncEngine?.glyphDocumentIdForName?.(
                                    name
                                );
                            const st = docId
                                ? w.cloudPlugin?._liveSession?.getGlyphTransportState?.(
                                      docId
                                  )
                                : null;
                            const adapter =
                                st &&
                                (st.kind === 'socket' ||
                                    st.kind === 'draining' ||
                                    st.kind === 'connecting')
                                    ? st.adapter
                                    : null;
                            return (
                                adapter?.connectionLifecycleState?.kind ===
                                    'live' &&
                                adapter?._ws?.readyState === WebSocket.OPEN
                            );
                        },
                        partedGlyph,
                        { timeout: 30000 }
                    );
                };
                const releaseLivePartedPin = async (page: Page) => {
                    await page
                        .evaluate(() => {
                            const w = window as any;
                            if (
                                w.fontManager &&
                                w.__fuzzOrigGetActiveEditorGlyphName
                            ) {
                                w.fontManager.getActiveEditorGlyphName =
                                    w.__fuzzOrigGetActiveEditorGlyphName;
                                delete w.__fuzzOrigGetActiveEditorGlyphName;
                                w.fontManager.notifyActiveEditorGlyphRoom?.();
                            }
                        })
                        .catch(() => {});
                };
                await Promise.all([
                    activateLiveParted(windows[2].page),
                    activateLiveParted(mainPage)
                ]);
                const {
                    width: initialMainPartedWidth,
                    m2Width: initialPartedM2Width
                } = await mainPage.evaluate((name) => {
                    const glyph = (window as any).currentFontModel?.findGlyph?.(
                        name
                    );
                    return {
                        width: glyph?.findDrawingById?.('M1')?.width ?? 0,
                        m2Width: glyph?.findDrawingById?.('M2')?.width ?? 0
                    };
                }, partedGlyph);
                const followerM2Delta = 11;
                const followerFsKey = 'com.counterpunch.fuzzPartedFollower';
                const followerFsVal = 'follower-after-drop';
                let tailFullInjected = false;
                try {
                    const partedResult = await windows[2].page.evaluate(
                        async (name) => {
                            const w = window as any;
                            const font = w.currentFontModel;
                            const bridge = w.patchSyncEngine;
                            const glyph = font?.findGlyph?.(name);
                            const drawings = glyph?.drawings ?? [];
                            const m1Drawing = glyph?.findDrawingById?.('M1');
                            if (!m1Drawing || !drawings.length) {
                                return {
                                    sent: false,
                                    keys: 0,
                                    contours: 0,
                                    enteredSendingParted: false,
                                    injected: false,
                                    midPartDropped: false
                                };
                            }
                            const docId =
                                bridge?.glyphDocumentIdForName?.(name);
                            const st = docId
                                ? w.cloudPlugin?._liveSession?.getGlyphTransportState?.(
                                      docId
                                  )
                                : null;
                            const adapter =
                                st &&
                                (st.kind === 'socket' ||
                                    st.kind === 'draining' ||
                                    st.kind === 'connecting')
                                    ? st.adapter
                                    : null;
                            const payloadChunk = 'x'.repeat(2048);
                            const keyCount = 600;
                            const contourCount = 40;
                            const appendPartedRects = (
                                drawing: any,
                                count: number,
                                xOffset: number
                            ) => {
                                for (let i = 0; i < count; i += 1) {
                                    const x0 = xOffset + (i % 10) * 40;
                                    const y0 = Math.floor(i / 10) * 40;
                                    const path = drawing.addPath(true);
                                    path.appendNode(x0, y0, 'Line', false);
                                    path.appendNode(x0 + 25, y0, 'Line', false);
                                    path.appendNode(
                                        x0 + 25,
                                        y0 + 25,
                                        'Line',
                                        false
                                    );
                                    path.appendNode(x0, y0 + 25, 'Line', false);
                                }
                            };
                            let enteredSendingParted = false;
                            let injected = false;
                            let midPartDropped = false;
                            const origSendNext =
                                adapter?._sendNextOutboundPart?.bind(adapter);
                            const origOnAck =
                                adapter?._onOutboundPartAcked?.bind(adapter);
                            let resolveHooksDone: (() => void) | null = null;
                            const hooksDone = new Promise<void>((resolve) => {
                                resolveHooksDone = resolve;
                            });
                            w.__fuzzHoldPart2 = true;
                            w.__fuzzReleasePart2 = () => {
                                w.__fuzzHoldPart2 = false;
                                if (adapter && origSendNext) {
                                    adapter._sendNextOutboundPart =
                                        origSendNext;
                                }
                                if (adapter && origOnAck) {
                                    adapter._onOutboundPartAcked = origOnAck;
                                }
                                if (
                                    adapter?.outboundQueueState?.kind ===
                                    'sending-parted'
                                ) {
                                    adapter._sendNextOutboundPart?.();
                                } else {
                                    adapter?._flushOutboundQueue?.();
                                }
                            };
                            if (adapter && origSendNext && origOnAck) {
                                adapter._sendNextOutboundPart = function () {
                                    const oqBefore = adapter.outboundQueueState;
                                    if (
                                        w.__fuzzHoldPart2 &&
                                        oqBefore?.kind === 'sending-parted' &&
                                        oqBefore.parted.next >= 1
                                    ) {
                                        // Hold part 2/N while M commits a
                                        // concurrent edit with part 1/N held in
                                        // M's `_partedInbound` (FG-1).
                                        return;
                                    }
                                    origSendNext();
                                    const oq = adapter.outboundQueueState;
                                    if (oq?.kind === 'sending-parted') {
                                        enteredSendingParted = true;
                                        if (
                                            !injected &&
                                            oq.parted?.inFlightSeq !== null &&
                                            adapter._ws?.readyState ===
                                                WebSocket.OPEN
                                        ) {
                                            injected = true;
                                            adapter._handleMessage(
                                                JSON.stringify({
                                                    type: 'error',
                                                    code: 'tail_full',
                                                    retryable: true,
                                                    seq: oq.parted.inFlightSeq,
                                                    message: 'tail_full'
                                                })
                                            );
                                        }
                                    }
                                };
                                adapter._onOutboundPartAcked = function (
                                    seq: number
                                ) {
                                    origOnAck(seq);
                                    const oq = adapter.outboundQueueState;
                                    if (
                                        !midPartDropped &&
                                        oq?.kind === 'sending-parted' &&
                                        oq.parted.next >= 1 &&
                                        oq.parted.next <
                                            oq.parted.parts.length &&
                                        adapter._ws?.readyState ===
                                            WebSocket.OPEN
                                    ) {
                                        midPartDropped = true;
                                        adapter._ws.close(
                                            4000,
                                            'fuzz-mid-part-drop'
                                        );
                                        resolveHooksDone?.();
                                    } else if (oq?.kind !== 'sending-parted') {
                                        resolveHooksDone?.();
                                    }
                                };
                            } else {
                                resolveHooksDone?.();
                            }
                            bridge.beginTransaction(
                                'Large parted geometry + format_specific update',
                                null,
                                {
                                    compileChangeSource: 'outline-edit',
                                    compileEditType: 'outline'
                                }
                            );
                            try {
                                for (const drawing of drawings) {
                                    appendPartedRects(drawing, contourCount, 0);
                                }
                                const nextFs: Record<string, string> = {
                                    ...(m1Drawing.format_specific ?? {})
                                };
                                for (let i = 0; i < keyCount; i += 1) {
                                    nextFs[`com.counterpunch.fuzzParted.${i}`] =
                                        `${i}:${payloadChunk}`;
                                }
                                m1Drawing.format_specific = nextFs;
                            } finally {
                                bridge.endTransaction();
                            }
                            await Promise.race([
                                hooksDone,
                                new Promise<void>((resolve) =>
                                    setTimeout(resolve, 15000)
                                )
                            ]);
                            return {
                                sent: true,
                                keys: keyCount,
                                contours: m1Drawing.shapes?.length ?? 0,
                                enteredSendingParted,
                                injected,
                                midPartDropped
                            };
                        },
                        partedGlyph
                    );
                    tailFullInjected = partedResult.injected === true;
                    expect(
                        partedResult.enteredSendingParted,
                        'multipart split: O2 glyph adapter entered sending-parted'
                    ).toBe(true);
                    expect(
                        partedResult.injected,
                        'multipart split: mid-part tail_full actually injected while sending-parted'
                    ).toBe(true);
                    expect(
                        partedResult.midPartDropped,
                        'multipart split: mid-part WS drop fired after part 0 ack for resume at part 1'
                    ).toBe(true);
                    expect(
                        partedResult.sent,
                        'multipart split: large geometry update committed on O2'
                    ).toBe(true);
                    // FG-1: while O2's part 2/N is held, wait for M to hold
                    // part 1/N in `_partedInbound`, then commit a concurrent
                    // small edit on M and verify M does not poison the document.
                    const concurrentMainDelta = 17;
                    try {
                        await mainPage.waitForFunction(
                            (name) => {
                                const w = window as any;
                                const docId =
                                    w.patchSyncEngine?.glyphDocumentIdForName?.(
                                        name
                                    );
                                const st = docId
                                    ? w.cloudPlugin?._liveSession?.getGlyphTransportState?.(
                                          docId
                                      )
                                    : null;
                                const adapter =
                                    st &&
                                    (st.kind === 'socket' ||
                                        st.kind === 'draining' ||
                                        st.kind === 'connecting')
                                        ? st.adapter
                                        : null;
                                return (adapter?._partedInbound?.size ?? 0) > 0;
                            },
                            partedGlyph,
                            { timeout: 30000 }
                        );
                        record(
                            `multipart split (FG-1): M holds O2 part 1/N in _partedInbound; committing concurrent edit on M`
                        );
                        const mainConcurrentCommitted = await mainPage.evaluate(
                            ({ name, dw }) => {
                                const w = window as any;
                                const bridge = w.patchSyncEngine;
                                const drawing = w.currentFontModel
                                    ?.findGlyph?.(name)
                                    ?.findDrawingById?.('M1');
                                if (!bridge || !drawing) {
                                    return false;
                                }
                                bridge.beginTransaction(
                                    'Concurrent width edit during peer multipart',
                                    null,
                                    {
                                        compileChangeSource:
                                            'keyboard-sidebearing',
                                        compileEditType: null
                                    }
                                );
                                try {
                                    drawing.width = (drawing.width ?? 0) + dw;
                                } finally {
                                    bridge.endTransaction();
                                }
                                return true;
                            },
                            { name: partedGlyph, dw: concurrentMainDelta }
                        );
                        expect(
                            mainConcurrentCommitted,
                            'multipart split (FG-1): M committed concurrent edit while holding peer part 1/N'
                        ).toBe(true);
                        await waitForCloudLiveIdle(mainPage, 30000);
                        const mainMidPartHealth = await mainPage.evaluate(
                            (name) => {
                                const w = window as any;
                                const docId =
                                    w.patchSyncEngine?.glyphDocumentIdForName?.(
                                        name
                                    );
                                const st = docId
                                    ? w.cloudPlugin?._liveSession?.getGlyphTransportState?.(
                                          docId
                                      )
                                    : null;
                                const adapter =
                                    st &&
                                    (st.kind === 'socket' ||
                                        st.kind === 'draining' ||
                                        st.kind === 'connecting')
                                        ? st.adapter
                                        : null;
                                return {
                                    broken: (
                                        w.__collabBrokenDocuments?.() ?? []
                                    ).length,
                                    lifecycleKind:
                                        adapter?.connectionLifecycleState
                                            ?.kind ?? null
                                };
                            },
                            partedGlyph
                        );
                        expect(
                            mainMidPartHealth.broken,
                            'multipart split (FG-1): M has zero broken documents after interleaved ownRow while holding part 1/N'
                        ).toBe(0);
                        expect(
                            mainMidPartHealth.lifecycleKind,
                            'multipart split (FG-1): M live socket stayed healthy across interleaved ownRow'
                        ).toBe('live');
                        // FG-2 (WS mid-part): while O2 still holds Part 2/N,
                        // trigger an HTTP GET /live catch-up on I (passing
                        // `matchCoreRevision: false`) so I observes Part 1/N
                        // alone and must recover via bounded retry once Part
                        // 2/N lands, with zero broken documents.
                        const wsPartedDocId = await inviteePage.evaluate(
                            (name) =>
                                (
                                    window as any
                                ).patchSyncEngine?.glyphDocumentIdForName?.(
                                    name
                                ) ?? null,
                            partedGlyph
                        );
                        if (wsPartedDocId) {
                            const wsPartedGlyphId = String(wsPartedDocId).slice(
                                'glyph:'.length
                            );
                            record(
                                `multipart split (FG-2): triggering I HTTP GET /live catch-up while O2 holds WS part 2/N`
                            );
                            await inviteePage.evaluate((glyphId) => {
                                const w = window as any;
                                const plugin = w.cloudPlugin;
                                const session = plugin?._liveSession;
                                if (session?.catchUpDocuments) {
                                    const origCatchUp =
                                        session.catchUpDocuments.bind(session);
                                    session.catchUpDocuments = (
                                        targets: unknown,
                                        opts: Record<string, unknown>
                                    ) => {
                                        session.catchUpDocuments = origCatchUp;
                                        return origCatchUp(targets, {
                                            ...opts,
                                            matchCoreRevision: false
                                        });
                                    };
                                }
                                plugin?.markGlyphCatchUpForceBody?.(glyphId);
                                plugin?._enqueueGlyphCatchUp?.([glyphId], {
                                    includeUnloaded: true
                                });
                            }, wsPartedGlyphId);
                            await inviteePage
                                .waitForFunction(
                                    (docId) => {
                                        const plugin = (window as any)
                                            .cloudPlugin;
                                        return (
                                            plugin?.getGlyphCatchUpState?.(
                                                docId
                                            )?.kind !== 'in-flight'
                                        );
                                    },
                                    wsPartedDocId,
                                    { timeout: 10000 }
                                )
                                .catch(() => {});
                        }
                        // FG-5 (CO-1/FG-1): commit a follower edit on O2
                        // behind the mid-part WS drop while part 2/N is still
                        // held, so O2 must resume part 2/N cleanly and flush
                        // the follower edit with zero ClockGapError and zero
                        // leaked `_partedOutboundProgress` entries.
                        record(
                            `multipart split (FG-5/CO-1): O2 commits follower edit behind mid-part WS drop on ${partedGlyph}`
                        );
                        const followerCommitted =
                            await windows[2].page.evaluate(
                                ({ name, dm2, fsKey, fsVal }) => {
                                    const w = window as any;
                                    const bridge = w.patchSyncEngine;
                                    const glyph =
                                        w.currentFontModel?.findGlyph?.(name);
                                    const m1Drawing =
                                        glyph?.findDrawingById?.('M1');
                                    const m2Drawing =
                                        glyph?.findDrawingById?.('M2');
                                    if (!bridge || !m1Drawing || !m2Drawing) {
                                        return false;
                                    }
                                    bridge.beginTransaction(
                                        'Follower edit behind mid-part WS drop',
                                        null,
                                        {
                                            compileChangeSource:
                                                'keyboard-sidebearing',
                                            compileEditType: null
                                        }
                                    );
                                    try {
                                        m2Drawing.width =
                                            (m2Drawing.width ?? 0) + dm2;
                                        m1Drawing.format_specific = {
                                            ...(m1Drawing.format_specific ??
                                                {}),
                                            [fsKey]: fsVal
                                        };
                                    } finally {
                                        bridge.endTransaction();
                                    }
                                    return true;
                                },
                                {
                                    name: partedGlyph,
                                    dm2: followerM2Delta,
                                    fsKey: followerFsKey,
                                    fsVal: followerFsVal
                                }
                            );
                        expect(
                            followerCommitted,
                            'multipart split (FG-5/CO-1): O2 committed follower edit behind mid-part WS drop'
                        ).toBe(true);
                    } finally {
                        await windows[2].page
                            .evaluate(() => {
                                (window as any).__fuzzReleasePart2?.();
                            })
                            .catch(() => {});
                    }
                    await waitForCloudLiveIdle(windows[2].page, 120000);
                    // FG-1 (WS sync-page over uncompacted parted geometry tail):
                    // connect I's glyph WebSocket and force a reconnect while
                    // O2's parted geometry tail is uncompacted in the room,
                    // asserting zero broken documents and live recovery.
                    record(
                        `multipart split (FG-1): I connects & reconnects glyph WebSocket over uncompacted parted geometry tail`
                    );
                    try {
                        await activateLiveParted(inviteePage);
                        await inviteePage.evaluate((name) => {
                            const w = window as any;
                            const docId =
                                w.patchSyncEngine?.glyphDocumentIdForName?.(
                                    name
                                );
                            const st = docId
                                ? w.cloudPlugin?._liveSession?.getGlyphTransportState?.(
                                      docId
                                  )
                                : null;
                            const adapter =
                                st &&
                                (st.kind === 'socket' ||
                                    st.kind === 'draining' ||
                                    st.kind === 'connecting')
                                    ? st.adapter
                                    : null;
                            adapter?._ws?.close?.(
                                4000,
                                'fuzz-parted-sync-page-reconnect'
                            );
                        }, partedGlyph);
                        await inviteePage.waitForFunction(
                            (name) => {
                                const w = window as any;
                                const docId =
                                    w.patchSyncEngine?.glyphDocumentIdForName?.(
                                        name
                                    );
                                const st = docId
                                    ? w.cloudPlugin?._liveSession?.getGlyphTransportState?.(
                                          docId
                                      )
                                    : null;
                                const adapter =
                                    st &&
                                    (st.kind === 'socket' ||
                                        st.kind === 'draining' ||
                                        st.kind === 'connecting')
                                        ? st.adapter
                                        : null;
                                return (
                                    adapter?.connectionLifecycleState?.kind ===
                                        'live' &&
                                    adapter?._ws?.readyState === WebSocket.OPEN
                                );
                            },
                            partedGlyph,
                            { timeout: 30000 }
                        );
                        const iSyncPageBroken = await inviteePage.evaluate(
                            () =>
                                ((window as any).__collabBrokenDocuments?.() ??
                                    []) as string[]
                        );
                        expect(
                            iSyncPageBroken,
                            'multipart split (FG-1): I has zero broken documents after WS connect/reconnect over parted geometry tail'
                        ).toEqual([]);
                    } finally {
                        await releaseLivePartedPin(inviteePage);
                        await openFuzzGlyph(
                            inviteePage,
                            'a',
                            FUZZ_STATIONS[0].id
                        ).catch(() => {});
                    }
                    await converge(
                        'after multipart split geometry update',
                        180000
                    );
                    const o2PartedOutboundProgressSize =
                        await windows[2].page.evaluate((name) => {
                            const w = window as any;
                            const docId =
                                w.patchSyncEngine?.glyphDocumentIdForName?.(
                                    name
                                );
                            const st = docId
                                ? w.cloudPlugin?._liveSession?.getGlyphTransportState?.(
                                      docId
                                  )
                                : null;
                            const adapter =
                                st &&
                                (st.kind === 'socket' ||
                                    st.kind === 'draining' ||
                                    st.kind === 'connecting')
                                    ? st.adapter
                                    : null;
                            return adapter?._partedOutboundProgress?.size ?? 0;
                        }, partedGlyph);
                    expect(
                        o2PartedOutboundProgressSize,
                        'multipart split (FG-5/CO-1): O2 _partedOutboundProgress is empty after mid-part resume + follower edit'
                    ).toBe(0);
                    const clockGapIssues = (
                        await Promise.all(
                            windows.map(async (win) => {
                                const found: string[] = [];
                                for (const err of win.errors) {
                                    if (/ClockGapError/i.test(err)) {
                                        found.push(`${win.name} error: ${err}`);
                                    }
                                }
                                for (const line of consoleTails.get(win.page) ??
                                    []) {
                                    if (/ClockGapError/i.test(line)) {
                                        found.push(
                                            `${win.name} console: ${line}`
                                        );
                                    }
                                }
                                const broken = await win.page.evaluate(
                                    () =>
                                        (
                                            (
                                                window as any
                                            ).__collabBrokenDocuments?.() ?? []
                                        ).map(
                                            (entry: {
                                                documentId: string;
                                                error: string;
                                            }) =>
                                                `${entry.documentId}: ${entry.error}`
                                        ) as string[]
                                );
                                for (const b of broken) {
                                    if (/ClockGapError/i.test(b)) {
                                        found.push(`${win.name} broken: ${b}`);
                                    }
                                }
                                return found;
                            })
                        )
                    ).flat();
                    expect(
                        clockGapIssues,
                        'multipart split (FG-5/CO-1): zero ClockGapError across all 5 windows after mid-part WS drop + follower edit'
                    ).toEqual([]);
                    const allWindowPartedStates = await Promise.all(
                        windows.map(async (win) => ({
                            window: win.name,
                            ...(await win.page.evaluate(
                                ({ name, fsKey }) => {
                                    const glyph = (
                                        window as any
                                    ).currentFontModel?.findGlyph?.(name);
                                    const m1 = glyph?.findDrawingById?.('M1');
                                    const m2 = glyph?.findDrawingById?.('M2');
                                    const fs = m1?.format_specific ?? {};
                                    return {
                                        hasFirst:
                                            typeof fs[
                                                'com.counterpunch.fuzzParted.0'
                                            ] === 'string',
                                        hasLast:
                                            typeof fs[
                                                'com.counterpunch.fuzzParted.599'
                                            ] === 'string',
                                        followerValue: fs[fsKey] ?? null,
                                        shapes: m1?.shapes?.length ?? 0,
                                        width: m1?.width ?? 0,
                                        m2Width: m2?.width ?? 0
                                    };
                                },
                                { name: partedGlyph, fsKey: followerFsKey }
                            ))
                        }))
                    );
                    for (const state of allWindowPartedStates) {
                        expect(
                            state.hasFirst && state.hasLast,
                            `multipart split: ${state.window} received all parted keys (tail_full injected=${tailFullInjected})`
                        ).toBe(true);
                        expect(
                            state.shapes,
                            `multipart split: ${state.window} received all parted contours cleanly`
                        ).toBe(partedResult.contours);
                        expect(
                            state.width,
                            `multipart split (FG-1): ${state.window} preserved M concurrent width edit across peer multipart merge`
                        ).toBe(initialMainPartedWidth + concurrentMainDelta);
                        expect(
                            state.followerValue,
                            `multipart split (FG-5/CO-1): ${state.window} converged O2 follower format_specific edit behind mid-part WS drop`
                        ).toBe(followerFsVal);
                        expect(
                            state.m2Width,
                            `multipart split (FG-5/CO-1): ${state.window} converged O2 follower M2 width edit behind mid-part WS drop`
                        ).toBe(initialPartedM2Width + followerM2Delta);
                    }

                    // Second >1 MiB multipart update on fuzz.parted (FG-2):
                    // switch O2 and M off fuzz.parted so O2 publishes via HTTP
                    // `/live` (`publishCloudDocumentUpdate`), hold O2's part
                    // 2/N mid-flight, and trigger an overlapping peer `GET /live`
                    // catch-up on I so I reads the room tail ending after part
                    // 1/N before part 2/N lands. Deletes 20 contours + 300 keys
                    // while adding 10 contours + 600 keys (DeleteSet in final part).
                    await Promise.all([
                        releaseLivePartedPin(windows[2].page),
                        releaseLivePartedPin(mainPage)
                    ]);
                    await Promise.all([
                        openFuzzGlyph(
                            windows[2].page,
                            'a',
                            FUZZ_STATIONS[0].id
                        ),
                        openFuzzGlyph(mainPage, 'a', FUZZ_STATIONS[0].id)
                    ]);
                    const partedDocId = await windows[2].page.evaluate(
                        (name) =>
                            (
                                window as any
                            ).patchSyncEngine?.glyphDocumentIdForName?.(name) ??
                            null,
                        partedGlyph
                    );
                    expect(
                        partedDocId,
                        'multipart HTTP (FG-2): resolved fuzz.parted documentId'
                    ).toBeTruthy();
                    const partedGlyphId = String(partedDocId).slice(
                        'glyph:'.length
                    );
                    await windows[2].page.waitForFunction(
                        (docId) => {
                            const session = (window as any).cloudPlugin
                                ?._liveSession;
                            const st = session?.getGlyphTransportState?.(docId);
                            return !(
                                st &&
                                (st.kind === 'socket' ||
                                    st.kind === 'draining' ||
                                    st.kind === 'connecting') &&
                                st.adapter
                            );
                        },
                        partedDocId,
                        { timeout: 30000 }
                    );
                    record(
                        `multipart split (FG-2): O2 commits >1 MiB HTTP /live geometry + key deletion update on ${partedGlyph} with overlapping I GET /live`
                    );
                    const isBenignPartedRouteError = (err: unknown) => {
                        const msg =
                            err instanceof Error ? err.message : String(err);
                        return /Route is already handled|Target page, context or browser has been closed|Request is already handled/i.test(
                            msg
                        );
                    };
                    let o2HttpPartCount = 0;
                    let o2HttpPart2Held = false;
                    let httpPart2Released = false;
                    let o2HttpPart2503Left = 1;
                    let o2HttpPart2401Left = 1;
                    let iMidPartGetCount = 0;
                    let iForceBodyRetry503Left = 1;
                    let resolvePart2Held: (() => void) | null = null;
                    const part2HeldPromise = new Promise<void>((resolve) => {
                        resolvePart2Held = resolve;
                    });
                    let releasePart2: (() => void) | null = null;
                    const releasePart2Promise = new Promise<void>((resolve) => {
                        releasePart2 = () => {
                            httpPart2Released = true;
                            resolve();
                        };
                    });
                    const matchesPartedUrl = (url: string) =>
                        url.includes(partedGlyphId) ||
                        url.includes(encodeURIComponent(String(partedDocId)));
                    const o2HttpPartHandler = async (route: any) => {
                        try {
                            if (
                                route.request().method() === 'POST' &&
                                matchesPartedUrl(route.request().url())
                            ) {
                                o2HttpPartCount += 1;
                                if (o2HttpPartCount === 2) {
                                    o2HttpPart2Held = true;
                                    resolvePart2Held?.();
                                    await releasePart2Promise;
                                }
                                if (o2HttpPartCount >= 2) {
                                    if (o2HttpPart2503Left > 0) {
                                        o2HttpPart2503Left -= 1;
                                        await route.fulfill({
                                            status: 503,
                                            contentType: 'application/json',
                                            body: JSON.stringify({
                                                code: 'validator_unavailable',
                                                retryable: true,
                                                error: 'fuzz transient 503 on HTTP multipart part 2/N'
                                            })
                                        });
                                        return;
                                    }
                                    if (o2HttpPart2401Left > 0) {
                                        o2HttpPart2401Left -= 1;
                                        await route.fulfill({
                                            status: 401,
                                            contentType: 'application/json',
                                            body: JSON.stringify({
                                                error: 'fuzz transient 401 on HTTP multipart part 2/N'
                                            })
                                        });
                                        return;
                                    }
                                }
                            }
                            await route.fallback();
                        } catch (err) {
                            if (!isBenignPartedRouteError(err)) {
                                throw err;
                            }
                        }
                    };
                    const iMidPartGetHandler = async (route: any) => {
                        try {
                            if (
                                route.request().method() === 'GET' &&
                                matchesPartedUrl(route.request().url())
                            ) {
                                if (o2HttpPart2Held && !httpPart2Released) {
                                    iMidPartGetCount += 1;
                                } else if (
                                    httpPart2Released &&
                                    iMidPartGetCount >= 1 &&
                                    iForceBodyRetry503Left > 0
                                ) {
                                    iForceBodyRetry503Left -= 1;
                                    await route.fulfill({
                                        status: 503,
                                        contentType: 'application/json',
                                        body: JSON.stringify({
                                            code: 'validator_unavailable',
                                            retryable: true,
                                            error: 'fuzz transient 503 on forceBody retry GET /live'
                                        })
                                    });
                                    return;
                                }
                            }
                            await route.fallback();
                        } catch (err) {
                            if (!isBenignPartedRouteError(err)) {
                                throw err;
                            }
                        }
                    };
                    let partedDeleteResult: {
                        sent: boolean;
                        contours: number;
                    } = { sent: false, contours: 0 };
                    try {
                        await windows[2].page.route(
                            '**/live*',
                            o2HttpPartHandler
                        );
                        await inviteePage.route('**/live*', iMidPartGetHandler);
                        partedDeleteResult = await windows[2].page.evaluate(
                            async (name) => {
                                const w = window as any;
                                const font = w.currentFontModel;
                                const bridge = w.patchSyncEngine;
                                const glyph = font?.findGlyph?.(name);
                                const drawings = glyph?.drawings ?? [];
                                const m1Drawing =
                                    glyph?.findDrawingById?.('M1');
                                if (!m1Drawing || !drawings.length) {
                                    return { sent: false, contours: 0 };
                                }
                                const payloadChunk = 'y'.repeat(2048);
                                bridge.beginTransaction(
                                    'Large parted geometry + key deletion update',
                                    null,
                                    {
                                        compileChangeSource: 'outline-edit',
                                        compileEditType: 'outline'
                                    }
                                );
                                try {
                                    for (const drawing of drawings) {
                                        for (let i = 0; i < 20; i += 1) {
                                            drawing.removeShape(0);
                                        }
                                        for (let i = 0; i < 10; i += 1) {
                                            const x0 = 500 + i * 35;
                                            const path = drawing.addPath(true);
                                            path.appendNode(
                                                x0,
                                                0,
                                                'Line',
                                                false
                                            );
                                            path.appendNode(
                                                x0 + 20,
                                                0,
                                                'Line',
                                                false
                                            );
                                            path.appendNode(
                                                x0 + 20,
                                                20,
                                                'Line',
                                                false
                                            );
                                            path.appendNode(
                                                x0,
                                                20,
                                                'Line',
                                                false
                                            );
                                        }
                                    }
                                    const nextFs: Record<string, string> = {
                                        ...(m1Drawing.format_specific ?? {})
                                    };
                                    for (let i = 0; i < 300; i += 1) {
                                        delete nextFs[
                                            `com.counterpunch.fuzzParted.${i}`
                                        ];
                                    }
                                    for (let i = 0; i < 600; i += 1) {
                                        nextFs[
                                            `com.counterpunch.fuzzPartedNext.${i}`
                                        ] = `${i}:${payloadChunk}`;
                                    }
                                    m1Drawing.format_specific = nextFs;
                                } finally {
                                    bridge.endTransaction();
                                }
                                return {
                                    sent: true,
                                    contours: m1Drawing.shapes?.length ?? 0
                                };
                            },
                            partedGlyph
                        );
                        expect(
                            partedDeleteResult.sent,
                            'multipart split (FG-2): large HTTP deletion update committed on O2'
                        ).toBe(true);
                        await withinTime(
                            part2HeldPromise,
                            30000,
                            'multipart split (FG-2): waiting for O2 HTTP POST /live part 2/N'
                        );
                        // Trigger an overlapping HTTP GET /live catch-up on I
                        // while part 1/N is durable in the room and part 2/N is
                        // still held. Pass `matchCoreRevision: false` on this
                        // one catch-up call so `catchUpCloudGlyphDocument` does
                        // not short-circuit on O2's pre-edit core revision
                        // (part 2/N has not published the new revision yet) and
                        // genuinely exercises `GET /live` + `_settleOneGlyphCatchUp`.
                        await inviteePage.evaluate((glyphId) => {
                            const w = window as any;
                            const plugin = w.cloudPlugin;
                            const session = plugin?._liveSession;
                            if (session?.catchUpDocuments) {
                                const origCatchUp =
                                    session.catchUpDocuments.bind(session);
                                session.catchUpDocuments = (
                                    targets: unknown,
                                    opts: Record<string, unknown>
                                ) => {
                                    session.catchUpDocuments = origCatchUp;
                                    return origCatchUp(targets, {
                                        ...opts,
                                        matchCoreRevision: false
                                    });
                                };
                            }
                            plugin?.markGlyphCatchUpForceBody?.(glyphId);
                            plugin?._enqueueGlyphCatchUp?.([glyphId], {
                                includeUnloaded: true
                            });
                        }, partedGlyphId);
                        await expect
                            .poll(() => iMidPartGetCount, {
                                timeout: 15000,
                                intervals: [50, 100, 200],
                                message:
                                    'multipart split (FG-2): I issued overlapping GET /live while part 2/N was held'
                            })
                            .toBeGreaterThanOrEqual(1);
                        // Let I's mid-part catch-up attempt finish processing
                        // before releasing part 2/N so `_settleOneGlyphCatchUp`
                        // genuinely observes the mid-multipart tail.
                        await inviteePage
                            .waitForFunction(
                                (docId) => {
                                    const plugin = (window as any).cloudPlugin;
                                    return (
                                        plugin?.getGlyphCatchUpState?.(docId)
                                            ?.kind !== 'in-flight'
                                    );
                                },
                                partedDocId,
                                { timeout: 10000 }
                            )
                            .catch(() => {});
                        // FG-1: arm forceBody before releasing
                        // part 2/N so I's post-release catch-up runs with
                        // `forceBody: true` and hits our injected transient
                        // 503 on `GET /live`, proving it retries instead of
                        // falsely settling and wiping `_glyphRevisionsAwaitingFetch`.
                        await inviteePage.evaluate((glyphId) => {
                            (
                                window as any
                            ).cloudPlugin?.markGlyphCatchUpForceBody?.(glyphId);
                        }, partedGlyphId);
                        releasePart2?.();
                        await waitForCloudLiveIdle(windows[2].page, 120000);
                        await expect
                            .poll(() => iForceBodyRetry503Left, {
                                timeout: 30000,
                                intervals: [50, 100, 200],
                                message:
                                    'multipart split (FG-1): I forceBody retry GET /live hit injected transient 503'
                            })
                            .toBe(0);
                    } finally {
                        releasePart2?.();
                        await waitForCloudLiveIdle(
                            windows[2].page,
                            120000
                        ).catch(() => {});
                        await windows[2].page
                            .unroute('**/live*', o2HttpPartHandler)
                            .catch(() => {});
                        await inviteePage
                            .unroute('**/live*', iMidPartGetHandler)
                            .catch(() => {});
                    }
                    expect(
                        o2HttpPart2Held,
                        'multipart split (FG-2): O2 published multipart update over HTTP /live'
                    ).toBe(true);
                    expect(
                        o2HttpPart2503Left,
                        'multipart split (FG-5): O2 HTTP multipart part 2/N hit injected transient 503'
                    ).toBe(0);
                    expect(
                        o2HttpPart2401Left,
                        'multipart split (FG-5): O2 HTTP multipart part 2/N hit injected transient 401 and resumed via httpPartProgress'
                    ).toBe(0);
                    expect(
                        iMidPartGetCount,
                        'multipart split (FG-2): I ran overlapping GET /live mid-multipart'
                    ).toBeGreaterThanOrEqual(1);
                    expect(
                        iForceBodyRetry503Left,
                        'multipart split (FG-1): I forceBody retry GET /live hit injected transient 503 and recovered'
                    ).toBe(0);
                    await waitForCloudLiveIdle(windows[2].page, 120000);
                    await converge(
                        'after multipart split deletion update',
                        180000
                    );
                    const iStaleRevisionsAfterForceBody =
                        await inviteePage.evaluate(
                            () =>
                                (window as any).patchSyncEngine
                                    ?._glyphRevisionsAwaitingFetch?.size ?? 0
                        );
                    expect(
                        iStaleRevisionsAfterForceBody,
                        'multipart split (FG-1): I has zero stale awaited revisions after forceBody 503 recovery'
                    ).toBe(0);
                    const mainPartedAfterDelete = await mainPage.evaluate(
                        (name) => {
                            const drawing = (window as any).currentFontModel
                                ?.findGlyph?.(name)
                                ?.findDrawingById?.('M1');
                            const fs = drawing?.format_specific ?? {};
                            return {
                                deletedKeyGone:
                                    fs['com.counterpunch.fuzzParted.0'] ===
                                    undefined,
                                survivingKeyPresent:
                                    typeof fs[
                                        'com.counterpunch.fuzzParted.599'
                                    ] === 'string',
                                nextKeyPresent:
                                    typeof fs[
                                        'com.counterpunch.fuzzPartedNext.599'
                                    ] === 'string',
                                shapes: drawing?.shapes?.length ?? 0
                            };
                        },
                        partedGlyph
                    );
                    expect(
                        mainPartedAfterDelete.deletedKeyGone &&
                            mainPartedAfterDelete.survivingKeyPresent &&
                            mainPartedAfterDelete.nextKeyPresent,
                        'multipart split: M applied multipart DeleteSet + replacement keys cleanly'
                    ).toBe(true);
                    expect(
                        mainPartedAfterDelete.shapes,
                        'multipart split: M contour count matches after multipart delete+add'
                    ).toBe(partedDeleteResult.contours);
                } finally {
                    await Promise.all([
                        releaseLivePartedPin(windows[2].page),
                        releaseLivePartedPin(mainPage)
                    ]);
                    await windows[2].page
                        .evaluate(() => {
                            (window as any).__fuzzReleasePart2?.();
                        })
                        .catch(() => {});
                    await Promise.all([
                        openFuzzGlyph(
                            windows[2].page,
                            'a',
                            FUZZ_STATIONS[0].id
                        ).catch(() => {}),
                        openFuzzGlyph(mainPage, 'a', FUZZ_STATIONS[0].id).catch(
                            () => {}
                        )
                    ]);
                    record(`multipart split: O2 deletes ${partedGlyph}`);
                    await applyFuzzEdit(windows[2].page, {
                        kind: 'glyph-delete',
                        master: 'M1',
                        name: partedGlyph
                    }).catch(() => {});
                }
                snapshot = await checkAll('after multipart split cleanup', {
                    convergeTimeout: 120000
                });
                step++;
            }

            // ── Phase 3c: a window closes with unsent edits, then reopens ─
            // Offline, so a glyph-shard edit (p/M1 vertical move, FH-42), a
            // kerning edit, and a cross-shard dependsOn glyph-add + component
            // reference (`fuzz.waldep` -> `a`) sit only in IndexedDB WAL when
            // the tab closes; M edits another node of p online while O2 is
            // closed, and the reopened tab must replay all WAL shards in
            // dependsOn order cleanly.
            {
                const walDepGlyph = `${FUZZ_NEW_GLYPH_PREFIX}waldep`;
                const station = pick(FUZZ_STATIONS).id;
                const pair = pick(FUZZ_KERN_PAIRS);
                const value = delta(8) * 10 + 7;
                const pContour = contoursOf(P)[0];
                const pNodesBefore =
                    pContour !== undefined
                        ? ((snapshot.glyphs[P] as any)?.M1?.shapes?.[pContour]
                              ?.nodes ?? [])
                        : [];
                const canCheckP =
                    pContour !== undefined && pNodesBefore.length >= 3;
                const pN0YBefore = canCheckP ? pNodesBefore[0][1] : 0;
                const pN2YBefore = canCheckP ? pNodesBefore[2][1] : 0;
                const behArWidthBefore = (snapshot.glyphs['beh-ar'] as any)?.M1
                    ?.width;
                let behArWalBurstDocId: string | null = null;
                record('tab close: O2 offline');
                await ownerSecondContext.setOffline(true);
                try {
                    if (canCheckP) {
                        record(`tab close: O2 moves ${P}/M1 node 0 by (0, 13)`);
                        await applyFuzzEdit(
                            windows[2].page,
                            {
                                kind: 'outline',
                                glyph: P,
                                master: 'M1',
                                shape: pContour,
                                node: 0,
                                dx: 0,
                                dy: 13
                            },
                            { awaitCloud: false }
                        );
                    }
                    record(`tab close: O2 sets ${pair}/${station} ${value}`);
                    await applyFuzzEdit(
                        windows[2].page,
                        { kind: 'kern', master: station, pair, value },
                        { awaitCloud: false }
                    );
                    record(
                        `tab close: O2 adds cross-shard dependsOn ${walDepGlyph} referencing a`
                    );
                    await windows[2].page.evaluate((name) => {
                        const w = window as any;
                        const font = w.currentFontModel;
                        const bridge = w.patchSyncEngine;
                        if (!font.findGlyph(name)) {
                            font.addGlyph(name, 'Base');
                        }
                        bridge.beginTransaction(
                            'Add offline WAL dependsOn component',
                            null,
                            {
                                compileChangeSource: 'component-property',
                                compileEditType: null
                            }
                        );
                        try {
                            const g = font.findGlyph(name);
                            for (const drawing of g?.drawings ?? []) {
                                drawing.addComponent('a', {
                                    translation: [0, 0],
                                    scale: [1, 1],
                                    rotation: 0,
                                    skew: [0, 0]
                                });
                            }
                        } finally {
                            bridge.endTransaction();
                        }
                    }, walDepGlyph);
                    // FG-1 (Cycle 70 / CT-264): same-ms 4-transaction burst on
                    // unkeyed `beh-ar` so all 4 WAL records share the same
                    // `createdAt` ms and form a causal Yjs clock chain on one
                    // document before tab close + reopen.
                    record(
                        'tab close (FG-1): O2 commits 4 same-ms WAL transactions on beh-ar'
                    );
                    const walBurstResult = await windows[2].page.evaluate(
                        () => {
                            const w = window as any;
                            const font = w.currentFontModel;
                            const bridge = w.patchSyncEngine;
                            const glyph = font?.findGlyph?.('beh-ar');
                            const m1 = glyph?.findDrawingById?.('M1');
                            const docId =
                                bridge?.glyphDocumentIdForName?.('beh-ar') ??
                                null;
                            if (!bridge || !glyph || !m1 || !docId) {
                                return { ok: false, docId };
                            }
                            const runTx = (
                                label: string,
                                compileChangeSource: string,
                                fn: () => void
                            ) => {
                                bridge.beginTransaction(label, null, {
                                    compileChangeSource,
                                    compileEditType: null
                                });
                                try {
                                    fn();
                                } finally {
                                    bridge.endTransaction();
                                    // Flush the outbound burst coalescer synchronously
                                    // after each transaction so all 4 edits become
                                    // distinct same-ms WAL rows on beh-ar (CT-264).
                                    bridge._cloudHold?.flushAll?.();
                                }
                            };
                            runTx(
                                'WAL same-ms burst 1',
                                'keyboard-sidebearing',
                                () => {
                                    m1.width = (m1.width ?? 0) + 3;
                                }
                            );
                            runTx(
                                'WAL same-ms burst 2',
                                'keyboard-sidebearing',
                                () => {
                                    m1.width = (m1.width ?? 0) + 5;
                                }
                            );
                            runTx('WAL same-ms burst 3', 'outline-edit', () => {
                                for (const d of glyph.drawings ?? []) {
                                    if (!d.isBackground) {
                                        d.addAnchor(100, 200, 'fuzz.walburst');
                                    }
                                }
                            });
                            runTx('WAL same-ms burst 4', 'outline-edit', () => {
                                const anchor = (m1.anchors ?? []).find(
                                    (a: any) => a.name === 'fuzz.walburst'
                                );
                                if (anchor) {
                                    anchor.x = 140;
                                    anchor.y = 260;
                                }
                            });
                            return { ok: true, docId };
                        }
                    );
                    expect(
                        walBurstResult.ok,
                        'tab close (FG-1): committed 4 same-ms WAL transactions on beh-ar'
                    ).toBe(true);
                    behArWalBurstDocId = walBurstResult.docId;
                    await expect
                        .poll(
                            () =>
                                windows[2].page.evaluate(
                                    () =>
                                        (window as any).cloudPlugin
                                            ?._liveSession?.pendingSyncCount ??
                                        0
                                ),
                            {
                                timeout: 30000,
                                message: 'tab close: the edits wait to be sent'
                            }
                        )
                        .toBeGreaterThan(0);
                    // Wait deterministically for the IndexedDB WAL write to
                    // finish before closing O2 (FG-6: replaces blind 1500ms sleep).
                    await expect
                        .poll(
                            () =>
                                windows[2].page.evaluate((docId) => {
                                    const wal = (window as any).cloudPlugin
                                        ?._liveSession?._wal;
                                    if (!wal) {
                                        return false;
                                    }
                                    const behArCount =
                                        wal.recordsFor?.(docId)?.length ?? 0;
                                    return (
                                        (wal._unpersisted?.size ?? 0) === 0 &&
                                        (wal._activeDbOps ?? 0) === 0 &&
                                        (wal.pendingCount ?? 0) > 0 &&
                                        behArCount >= 4
                                    );
                                }, behArWalBurstDocId),
                            {
                                timeout: 15000,
                                intervals: [20, 40, 80, 150],
                                message:
                                    'tab close: WAL IDB persistence finished (including all 4 FG-1 beh-ar records) before O2 closes'
                            }
                        )
                        .toBe(true);
                    const behArWalRecordCount = await windows[2].page.evaluate(
                        (docId) =>
                            (
                                window as any
                            ).cloudPlugin?._liveSession?._wal?.recordsFor?.(
                                docId
                            )?.length ?? 0,
                        behArWalBurstDocId
                    );
                    expect(
                        behArWalRecordCount,
                        'tab close (FG-1): WAL holds all 4 same-ms records for beh-ar before close'
                    ).toBeGreaterThanOrEqual(4);
                    preCloseO2Trace = await readCollabTrace(
                        windows[2].page
                    ).catch(() => null);
                    record('tab close: O2 closes');
                    await windows[2].page.close();
                } finally {
                    await ownerSecondContext.setOffline(false);
                }
                if (canCheckP) {
                    record(
                        `while O2 closed: M moves ${P}/M1 node 2 by (0, -11)`
                    );
                    await applyFuzzEdit(mainPage, {
                        kind: 'outline',
                        glyph: P,
                        master: 'M1',
                        shape: pContour,
                        node: 2,
                        dx: 0,
                        dy: -11
                    });
                }
                const reopened = await openCloudWindow(
                    ownerSecondContext,
                    editorHref
                );
                await openEditor(reopened.page);
                windows[2].page = reopened.page;
                windows[2].errors = reopened.errors;
                trafficNames.set(reopened.page, 'O2');
                record('tab close: O2 reopened');
                // Glyphs the text does not show load as the overview shows
                // them, the re-added one among them.
                const loaded = await loadCatalogGlyphs(reopened.page);
                if (loaded.length) {
                    record(`tab close: O2 loads ${loaded.join(', ')}`);
                }
                snapshot = await checkAll('after O2 reopened', {
                    convergeTimeout: 180000
                });
                expect(
                    snapshot.kerning[station]?.[pair],
                    'tab close: the unsent edit was sent by the reopened tab'
                ).toBe(value);
                expect(
                    snapshot.deps[walDepGlyph]?.a,
                    'tab close: cross-shard dependsOn WAL glyph + component survived'
                ).toBe('component');
                if (canCheckP) {
                    const pNodesAfter = (snapshot.glyphs[P] as any).M1.shapes[
                        pContour
                    ].nodes;
                    expect(
                        pNodesAfter[0][1],
                        'tab close: O2 offline glyph WAL edit survived'
                    ).toBe(pN0YBefore + 13);
                    expect(
                        pNodesAfter[2][1],
                        'tab close: M online glyph edit survived'
                    ).toBe(pN2YBefore - 11);
                }
                if (typeof behArWidthBefore === 'number') {
                    expect(
                        (snapshot.glyphs['beh-ar'] as any)?.M1?.width,
                        'tab close (FG-1): same-ms 4-tx WAL width burst survived in order'
                    ).toBe(behArWidthBefore + 8);
                    const walBurstAnchor = (
                        ((snapshot.glyphs['beh-ar'] as any)?.M1?.anchors ??
                            []) as Array<[string, number, number]>
                    ).find((a) => a[0] === 'fuzz.walburst');
                    expect(
                        walBurstAnchor,
                        'tab close (FG-1): same-ms 4-tx WAL anchor add+move survived in causal order'
                    ).toEqual(['fuzz.walburst', 140, 260]);
                }
                step++;
            }

            // ── Phase 3c-peer-wal (FG-1): peer-tab WAL BroadcastChannel drop ─
            // Isolate only O2's room HTTP + WS traffic (keeping
            // ownerSecondContext online) so O2 queues both a font-core WS edit
            // and a non-active beh-ar HTTP-outbox edit into the shared IDB WAL.
            // A second main tab in ownerSecondContext replays and acknowledges
            // those rows and broadcasts `{ dropped: keys }` over
            // `WAL_PEER_CHANNEL`; O2 must receive the drop while still isolated
            // and cleanly retire the externally-acked outbox entries on
            // reconnect without wedging `sendableOutboxPrefix()` (CT-267).
            {
                const o2Page = windows[2].page;
                const peerWalStation = pick(FUZZ_STATIONS).id;
                const peerWalPair = pick(FUZZ_KERN_PAIRS);
                const prevPeerKern =
                    snapshot.kerning[peerWalStation]?.[peerWalPair] ?? 0;
                const peerWalKernValue = prevPeerKern === 23 ? -17 : 23;
                const behArWidthBefore = (snapshot.glyphs['beh-ar'] as any)?.M1
                    ?.width;
                const roomHost = new URL(LOCAL_ROOM_ORIGIN).host.replace(
                    /[.*+?^${}()|[\]\\]/g,
                    '\\$&'
                );
                const roomOriginPattern = new RegExp(
                    `^(https?|wss?)://${roomHost}/`
                );
                let o2Blocked = true;
                const isBenignRouteError = (err: unknown) =>
                    /Route is already handled|Target page, context or browser has been closed|Request is already handled/i.test(
                        err instanceof Error ? err.message : String(err)
                    );
                const o2HttpBlockHandler = async (route: any) => {
                    try {
                        if (o2Blocked) {
                            await route.abort('internetdisconnected');
                            return;
                        }
                        await route.continue();
                    } catch (err) {
                        if (!isBenignRouteError(err)) {
                            throw err;
                        }
                    }
                };
                let peerTab: Awaited<
                    ReturnType<typeof openCloudWindow>
                > | null = null;
                record(
                    'peer-tab WAL (FG-1): isolating O2 room traffic & queuing font-core + beh-ar WAL edits'
                );
                try {
                    await o2Page.route(roomOriginPattern, o2HttpBlockHandler);
                    await o2Page.routeWebSocket(roomOriginPattern, (ws) => {
                        if (o2Blocked) {
                            void ws.close();
                            return;
                        }
                        ws.connectToServer();
                    });
                    await o2Page.evaluate(() => {
                        const session = (window as any).cloudPlugin
                            ?._liveSession;
                        const states: Map<string, any> | undefined =
                            session?._transportStates;
                        if (!states) {
                            return;
                        }
                        for (const [, st] of states) {
                            const adapter =
                                st &&
                                (st.kind === 'socket' ||
                                    st.kind === 'draining' ||
                                    st.kind === 'connecting')
                                    ? st.adapter
                                    : null;
                            if (
                                adapter?._ws &&
                                (adapter._ws.readyState === WebSocket.OPEN ||
                                    adapter._ws.readyState ===
                                        WebSocket.CONNECTING)
                            ) {
                                adapter._ws.close(
                                    4000,
                                    'fuzz-peer-wal-offline'
                                );
                            }
                        }
                    });
                    await expect
                        .poll(
                            () =>
                                o2Page.evaluate(() => {
                                    const session = (window as any).cloudPlugin
                                        ?._liveSession;
                                    const coreSt =
                                        session?.getGlyphTransportState?.(
                                            'font-core'
                                        );
                                    const adapter =
                                        coreSt &&
                                        (coreSt.kind === 'socket' ||
                                            coreSt.kind === 'draining' ||
                                            coreSt.kind === 'connecting')
                                            ? coreSt.adapter
                                            : null;
                                    return (
                                        adapter?._ws?.readyState !==
                                        WebSocket.OPEN
                                    );
                                }),
                            {
                                timeout: 10000,
                                intervals: [20, 40, 80, 150],
                                message:
                                    'peer-tab WAL (FG-1): O2 font-core WS closed before queuing offline WAL edits'
                            }
                        )
                        .toBe(true);
                    await applyFuzzEdit(
                        o2Page,
                        {
                            kind: 'kern',
                            master: peerWalStation,
                            pair: peerWalPair,
                            value: peerWalKernValue
                        },
                        { awaitCloud: false }
                    );
                    const behArEditInfo = await o2Page.evaluate(() => {
                        const w = window as any;
                        const font = w.currentFontModel;
                        const bridge = w.patchSyncEngine;
                        bridge?._cloudHold?.flushAll?.();
                        const glyph = font?.findGlyph?.('beh-ar');
                        const m1 = glyph?.findDrawingById?.('M1');
                        const docId =
                            bridge?.glyphDocumentIdForName?.('beh-ar') ?? null;
                        if (!bridge || !glyph || !m1 || !docId) {
                            return { ok: false, docId };
                        }
                        bridge.beginTransaction(
                            'Peer WAL beh-ar edit 1',
                            null,
                            {
                                compileChangeSource: 'keyboard-sidebearing',
                                compileEditType: null
                            }
                        );
                        try {
                            m1.width = (m1.width ?? 0) + 7;
                        } finally {
                            bridge.endTransaction();
                            bridge._cloudHold?.flushAll?.();
                        }
                        return { ok: true, docId };
                    });
                    expect(
                        behArEditInfo.ok && !!behArEditInfo.docId,
                        'peer-tab WAL (FG-1): O2 queued non-active beh-ar/M1 edit'
                    ).toBe(true);
                    const behArDocId = behArEditInfo.docId as string;
                    await expect
                        .poll(
                            () =>
                                o2Page.evaluate((docId) => {
                                    const wal = (window as any).cloudPlugin
                                        ?._liveSession?._wal;
                                    if (!wal) {
                                        return false;
                                    }
                                    const kernCount = (
                                        wal.replayableRecords?.() ?? []
                                    ).filter(
                                        (r: any) =>
                                            r?.documentId === 'font-core' ||
                                            String(
                                                r?.documentId ?? ''
                                            ).startsWith('kerning:')
                                    ).length;
                                    const behArCount =
                                        wal.recordsFor?.(docId)?.length ?? 0;
                                    return (
                                        (wal._unpersisted?.size ?? 0) === 0 &&
                                        (wal._activeDbOps ?? 0) === 0 &&
                                        (wal.pendingCount ?? 0) >= 2 &&
                                        kernCount >= 1 &&
                                        behArCount >= 1
                                    );
                                }, behArDocId),
                            {
                                timeout: 15000,
                                intervals: [20, 40, 80, 150],
                                message:
                                    'peer-tab WAL (FG-1): O2 persisted kerning + beh-ar edits to shared IDB WAL'
                            }
                        )
                        .toBe(true);
                    const o2WalSnapshot = await o2Page.evaluate((docId) => {
                        const plugin = (window as any).cloudPlugin;
                        const wal = plugin?._liveSession?._wal;
                        const asset = String(plugin?.activeAssetId ?? '');
                        const kernEntries = (wal?.replayableRecords?.() ?? [])
                            .filter(
                                (r: any) =>
                                    r?.documentId === 'font-core' ||
                                    String(r?.documentId ?? '').startsWith(
                                        'kerning:'
                                    )
                            )
                            .map((r: any) => ({
                                documentId: String(r?.documentId ?? ''),
                                clientTransactionId: String(
                                    r?.clientTransactionId ?? ''
                                )
                            }))
                            .filter(
                                (e: any) =>
                                    Boolean(e.documentId) &&
                                    Boolean(e.clientTransactionId)
                            );
                        const behArTxIds = (wal?.recordsFor?.(docId) ?? [])
                            .map((r: any) =>
                                String(r?.clientTransactionId ?? '')
                            )
                            .filter(Boolean);
                        return { assetId: asset, kernEntries, behArTxIds };
                    }, behArDocId);
                    expect(
                        o2WalSnapshot.kernEntries.length,
                        'peer-tab WAL (FG-1): captured kerning WAL tx IDs'
                    ).toBeGreaterThanOrEqual(1);
                    expect(
                        o2WalSnapshot.behArTxIds.length,
                        'peer-tab WAL (FG-1): captured beh-ar WAL tx IDs'
                    ).toBeGreaterThanOrEqual(1);
                    record(
                        'peer-tab WAL (FG-1): opening peerTab in ownerSecondContext to replay shared WAL'
                    );
                    peerTab = await openCloudWindow(
                        ownerSecondContext,
                        editorHref
                    );
                    await waitForCloudLiveIdle(peerTab.page, 120000);
                    expect(
                        peerTab.errors,
                        'peer-tab WAL (FG-1): peerTab had zero page errors while replaying shared WAL'
                    ).toEqual([]);
                    await expect
                        .poll(
                            () =>
                                o2Page.evaluate(
                                    ({
                                        asset,
                                        kernEntries,
                                        behArDoc,
                                        behArIds
                                    }) => {
                                        const session = (window as any)
                                            .cloudPlugin?._liveSession;
                                        const wal = session?._wal;
                                        if (!wal) {
                                            return null;
                                        }
                                        const allCoreAcked = kernEntries.every(
                                            (entry: {
                                                documentId: string;
                                                clientTransactionId: string;
                                            }) =>
                                                wal.isAcknowledged?.({
                                                    assetId: asset,
                                                    documentId:
                                                        entry.documentId,
                                                    clientTransactionId:
                                                        entry.clientTransactionId
                                                }) === true
                                        );
                                        const allBehArAcked = behArIds.every(
                                            (clientTransactionId: string) =>
                                                wal.isAcknowledged?.({
                                                    assetId: asset,
                                                    documentId: behArDoc,
                                                    clientTransactionId
                                                }) === true
                                        );
                                        const behArState =
                                            session.getGlyphTransportState?.(
                                                behArDoc
                                            ) ?? null;
                                        const behArOutboxPackets =
                                            behArState?.kind === 'http' ||
                                            behArState?.kind === 'connecting' ||
                                            behArState?.kind === 'draining'
                                                ? (behArState.outbox?.packets
                                                      ?.length ?? 0)
                                                : 0;
                                        return {
                                            pendingCount:
                                                wal.pendingCount ?? -1,
                                            allCoreAcked,
                                            allBehArAcked,
                                            behArTransportKind:
                                                behArState?.kind ?? null,
                                            behArOutboxPackets
                                        };
                                    },
                                    {
                                        asset: o2WalSnapshot.assetId,
                                        kernEntries: o2WalSnapshot.kernEntries,
                                        behArDoc: behArDocId,
                                        behArIds: o2WalSnapshot.behArTxIds
                                    }
                                ),
                            {
                                timeout: 20000,
                                intervals: [25, 50, 100, 150],
                                message:
                                    'peer-tab WAL (FG-1): O2 received WAL_PEER_CHANNEL drop, acknowledged both font-core + beh-ar tx IDs, and retired beh-ar HTTP outbox while still isolated'
                            }
                        )
                        .toEqual({
                            pendingCount: 0,
                            allCoreAcked: true,
                            allBehArAcked: true,
                            behArTransportKind: null,
                            behArOutboxPackets: 0
                        });
                } finally {
                    if (peerTab && !peerTab.page.isClosed()) {
                        await peerTab.page.close().catch(() => {});
                    }
                    o2Blocked = false;
                    await o2Page
                        .unroute(roomOriginPattern, o2HttpBlockHandler)
                        .catch(() => {});
                }
                record(
                    'peer-tab WAL (FG-1): O2 unblocked, awaiting reconnect & committing follow-up beh-ar/M1 edit'
                );
                await waitForCloudLiveIdle(o2Page, 120000);
                await o2Page.evaluate(() => {
                    const w = window as any;
                    const font = w.currentFontModel;
                    const bridge = w.patchSyncEngine;
                    const glyph = font?.findGlyph?.('beh-ar');
                    const m1 = glyph?.findDrawingById?.('M1');
                    if (!bridge || !glyph || !m1) {
                        throw new Error(
                            'peer-tab WAL (FG-1): beh-ar/M1 missing on O2 after reconnect'
                        );
                    }
                    bridge.beginTransaction('Peer WAL beh-ar follow-up', null, {
                        compileChangeSource: 'keyboard-sidebearing',
                        compileEditType: null
                    });
                    try {
                        m1.width = (m1.width ?? 0) + 5;
                    } finally {
                        bridge.endTransaction();
                        bridge._cloudHold?.flushAll?.();
                    }
                });
                snapshot = await checkAll('after peer-tab WAL drop recovery', {
                    convergeTimeout: 120000
                });
                expect(
                    snapshot.kerning[peerWalStation]?.[peerWalPair],
                    'peer-tab WAL (FG-1): peerTab-replayed font-core kerning edit survived'
                ).toBe(peerWalKernValue);
                if (typeof behArWidthBefore === 'number') {
                    expect(
                        (snapshot.glyphs['beh-ar'] as any)?.M1?.width,
                        'peer-tab WAL (FG-1): peerTab-replayed beh-ar (+7) and O2 post-drop follow-up (+5) both survived'
                    ).toBe(behArWidthBefore + 12);
                }
                step++;
            }

            // ── Phase 3c-delete-race: remote glyph deletion vs offline WAL edit ─
            // M adds scratch glyph `fuzz.delrace` and converges; O2 goes offline
            // and queues an outline edit to `fuzz.delrace` into its WAL while M
            // deletes `fuzz.delrace` online. On reconnect O2 must drain its WAL
            // cleanly with zero broken docs and all 5 windows must converge.
            {
                const delRaceGlyph = `${FUZZ_NEW_GLYPH_PREFIX}delrace`;
                record(`delete-race: M adds ${delRaceGlyph}`);
                await applyFuzzEdit(mainPage, {
                    kind: 'glyph-add',
                    master: 'M1',
                    name: delRaceGlyph
                });
                await converge('after adding fuzz.delrace', 90000);
                record(`delete-race: O2 offline and edits ${delRaceGlyph}`);
                await ownerSecondContext.setOffline(true);
                try {
                    await windows[2].page.evaluate((name) => {
                        const w = window as any;
                        const font = w.currentFontModel;
                        const bridge = w.patchSyncEngine;
                        const glyph = font?.findGlyph?.(name);
                        const drawing = glyph?.findDrawingById?.('M1');
                        if (!drawing) return;
                        bridge.beginTransaction(
                            'Offline edit before remote delete',
                            null,
                            {
                                compileChangeSource: 'outline-edit',
                                compileEditType: 'outline'
                            }
                        );
                        try {
                            drawing.width = (drawing.width ?? 400) + 25;
                        } finally {
                            bridge.endTransaction();
                        }
                    }, delRaceGlyph);
                    record(
                        `delete-race: M deletes ${delRaceGlyph} online while O2 is offline`
                    );
                    await applyFuzzEdit(mainPage, {
                        kind: 'glyph-delete',
                        master: 'M1',
                        name: delRaceGlyph
                    });
                } finally {
                    await ownerSecondContext.setOffline(false);
                    record('delete-race: O2 online');
                }
                await waitForCloudLiveIdle(windows[2].page, 120000);
                snapshot = await checkAll('after delete-race reconnect', {
                    convergeTimeout: 180000
                });
                const o2PendingDelRace = await windows[2].page.evaluate(
                    () =>
                        (window as any).cloudPlugin?._liveSession
                            ?.pendingSyncCount ?? 0
                );
                expect(
                    o2PendingDelRace,
                    'delete-race: O2 WAL drained cleanly'
                ).toBe(0);
                expect(
                    snapshot.glyphs[delRaceGlyph] ?? null,
                    'delete-race: deleted glyph stays absent across all 5 windows'
                ).toBeNull();
                step++;
            }

            // ── Phase 3c-live-delete-race (FG-1): online live-WS glyph room edit vs concurrent remote glyph deletion ─
            // M adds scratch glyph `fuzz.livedel` and converges; O2 opens
            // `fuzz.livedel` in its outline editor so O2 holds a live synced
            // WebSocket CloudAdapter on that glyph room. While both are online,
            // O2 commits a live-WS width edit concurrently with M deleting
            // `fuzz.livedel`. Verifies clean WS teardown (no zombie
            // liveDocumentIds / transport state), no resurrection, zero broken
            // docs, and full 5-window binary parity.
            {
                const o2Page = windows[2].page;
                const liveDelGlyph = `${FUZZ_NEW_GLYPH_PREFIX}livedel`;
                record(`live-delete-race (FG-1): M adds ${liveDelGlyph}`);
                await applyFuzzEdit(mainPage, {
                    kind: 'glyph-add',
                    master: 'M1',
                    name: liveDelGlyph
                });
                await converge('after adding fuzz.livedel', 90000);
                const liveDelDocId = await o2Page.evaluate((name) => {
                    return (
                        (
                            window as any
                        ).patchSyncEngine?.glyphDocumentIdForName?.(name) ??
                        null
                    );
                }, liveDelGlyph);
                expect(
                    liveDelDocId,
                    `live-delete-race (FG-1): resolved glyph document id for ${liveDelGlyph}`
                ).toBeTruthy();

                try {
                    await o2Page.evaluate((name) => {
                        const w = window as any;
                        const editor = w.glyphCanvas?.outlineEditor;
                        if (editor) {
                            editor.active = true;
                            editor.currentGlyphName = name;
                        }
                        w.fontManager?.notifyActiveEditorGlyphRoom?.();
                    }, liveDelGlyph);
                    await expect
                        .poll(
                            () =>
                                o2Page.evaluate((docId) => {
                                    const session = (window as any).cloudPlugin
                                        ?._liveSession;
                                    const st =
                                        session?.getGlyphTransportState?.(
                                            docId
                                        ) ?? null;
                                    return (
                                        st?.kind === 'socket' &&
                                        st.adapter?.isTransportSynced?.() ===
                                            true
                                    );
                                }, liveDelDocId as string),
                            {
                                timeout: 30000,
                                intervals: [25, 50, 100, 200],
                                message: `live-delete-race (FG-1): O2 opened synced live WS room for ${liveDelGlyph}`
                            }
                        )
                        .toBe(true);

                    record(
                        `live-delete-race (FG-1): O2 edits ${liveDelGlyph} over live WS concurrently with M deleting it`
                    );
                    await Promise.all([
                        o2Page.evaluate((name) => {
                            const w = window as any;
                            const bridge = w.patchSyncEngine;
                            const drawing = w.currentFontModel
                                ?.findGlyph?.(name)
                                ?.findDrawingById?.('M1');
                            if (!bridge || !drawing) {
                                return;
                            }
                            bridge.beginTransaction(
                                'Online live-WS edit before remote delete',
                                null,
                                {
                                    compileChangeSource: 'keyboard-sidebearing',
                                    compileEditType: null
                                }
                            );
                            try {
                                drawing.width = (drawing.width ?? 400) + 27;
                            } finally {
                                bridge.endTransaction();
                                bridge._cloudHold?.flushAll?.();
                            }
                        }, liveDelGlyph),
                        applyFuzzEdit(mainPage, {
                            kind: 'glyph-delete',
                            master: 'M1',
                            name: liveDelGlyph
                        })
                    ]);

                    await waitForCloudLiveIdle(o2Page, 120000);
                    snapshot = await checkAll('after live-WS delete-race', {
                        convergeTimeout: 180000
                    });
                    expect(
                        snapshot.glyphs[liveDelGlyph] ?? null,
                        'live-delete-race (FG-1): deleted glyph stays absent across all 5 windows'
                    ).toBeNull();
                    await expect
                        .poll(
                            () =>
                                o2Page.evaluate((docId) => {
                                    const session = (window as any).cloudPlugin
                                        ?._liveSession;
                                    const liveIds: string[] =
                                        session?.liveDocumentIds?.() ?? [];
                                    const transport =
                                        session?.getGlyphTransportState?.(
                                            docId
                                        ) ?? null;
                                    return {
                                        hasLiveId: liveIds.includes(docId),
                                        transportKind: transport?.kind ?? null,
                                        pendingSyncCount:
                                            session?.pendingSyncCount ?? 0
                                    };
                                }, liveDelDocId as string),
                            {
                                timeout: 15000,
                                intervals: [25, 50, 100, 200],
                                message:
                                    'live-delete-race (FG-1): O2 tore down deleted glyph live WS adapter cleanly'
                            }
                        )
                        .toEqual({
                            hasLiveId: false,
                            transportKind: null,
                            pendingSyncCount: 0
                        });
                } finally {
                    await o2Page
                        .evaluate((name) => {
                            const w = window as any;
                            const editor = w.glyphCanvas?.outlineEditor;
                            if (editor && editor.currentGlyphName === name) {
                                editor.active = false;
                                editor.currentGlyphName = null;
                            }
                            w.fontManager?.notifyActiveEditorGlyphRoom?.();
                        }, liveDelGlyph)
                        .catch(() => {});
                    await mainPage
                        .evaluate(async (name) => {
                            const w = window as any;
                            if (w.currentFontModel?.findGlyph?.(name)) {
                                w.currentFontModel.deleteGlyphs([name]);
                                await w.patchSyncEngine?.waitForPendingCloudCommits?.();
                            }
                        }, liveDelGlyph)
                        .catch(() => {});
                }
                step++;
            }

            // ── Phase 3d: linked window edits + shared-history undo while main is offline ─
            // I moves p/M1 node 0 vertically online, converges, then I+L2 go
            // offline: L2 undoes I's edit (shared history across main+linked)
            // and moves p/M1 node 1 vertically while M concurrently moves p/M1
            // node 2 vertically online; on reconnect all 5 windows must merge.
            {
                const pContour = contoursOf(P)[0];
                const pNodesBefore =
                    pContour !== undefined
                        ? ((snapshot.glyphs[P] as any)?.M1?.shapes?.[pContour]
                              ?.nodes ?? [])
                        : [];
                if (pContour !== undefined && pNodesBefore.length >= 3) {
                    const n0YBefore = pNodesBefore[0][1];
                    const n1YBefore = pNodesBefore[1][1];
                    const n2YBefore = pNodesBefore[2][1];
                    record(
                        `offline linked relay setup: I moves ${P}/M1 node 0 by (0, 11) online`
                    );
                    await applyFuzzEdit(inviteePage, {
                        kind: 'outline',
                        glyph: P,
                        master: 'M1',
                        shape: pContour,
                        node: 0,
                        dx: 0,
                        dy: 11
                    });
                    await converge('before I+L2 offline shared undo', 90000);
                    record('I+L2 offline');
                    await inviteeContext.setOffline(true);
                    try {
                        record(
                            `offline linked relay: L2 undoes I's ${P}/M1 edit and moves node 1 by (0, -7)`
                        );
                        await applyFuzzEdit(
                            inviteeLinkedPage,
                            { kind: 'undo', glyph: P, master: 'M1' },
                            { awaitCloud: false }
                        );
                        await applyFuzzEdit(
                            inviteeLinkedPage,
                            {
                                kind: 'outline',
                                glyph: P,
                                master: 'M1',
                                shape: pContour,
                                node: 1,
                                dx: 0,
                                dy: -7
                            },
                            { awaitCloud: false }
                        );
                        record(
                            `while I+L2 offline: M moves ${P}/M1 node 2 by (0, 5)`
                        );
                        await applyFuzzEdit(mainPage, {
                            kind: 'outline',
                            glyph: P,
                            master: 'M1',
                            shape: pContour,
                            node: 2,
                            dx: 0,
                            dy: 5
                        });
                    } finally {
                        await inviteeContext.setOffline(false);
                        record('I+L2 online');
                    }
                    snapshot = await checkAll('after I+L2 offline relay', {
                        convergeTimeout: 180000
                    });
                    const iPendingAfter = await inviteePage.evaluate(
                        () =>
                            (window as any).cloudPlugin?._liveSession
                                ?.pendingSyncCount ?? 0
                    );
                    expect(
                        iPendingAfter,
                        'I+L2 offline relay: I WAL drained cleanly'
                    ).toBe(0);
                    const pNodesAfter = (snapshot.glyphs[P] as any).M1.shapes[
                        pContour
                    ].nodes;
                    expect(
                        pNodesAfter[0][1],
                        'I+L2 offline relay: L2 offline undo of I node 0 survived'
                    ).toBe(n0YBefore);
                    expect(
                        pNodesAfter[1][1],
                        'I+L2 offline relay: L2 node 1 edit survived'
                    ).toBe(n1YBefore - 7);
                    expect(
                        pNodesAfter[2][1],
                        'I+L2 offline relay: M node 2 edit survived'
                    ).toBe(n2YBefore + 5);

                    // Linked-window read-only refusal + replay (`_refusedWhileReadOnly`
                    // in window-sync.ts): temporarily mark main window I read-only
                    // while L2 edits p/M1 node 1, verify I queues the refused linked
                    // packet rather than breaking the doc, then restore I writable
                    // and assert clean replay + 5-window convergence.
                    record(
                        `read-only linked relay: L2 moves ${P}/M1 node 1 by (0, 3) while I is read-only`
                    );
                    const pDocIdOnI = await inviteePage.evaluate(
                        (name) =>
                            (
                                window as any
                            ).patchSyncEngine?.glyphDocumentIdForName?.(name),
                        P
                    );
                    let refusedQueuedCount = 0;
                    try {
                        await inviteePage.evaluate(() => {
                            (window as any).patchSyncEngine?.setReadOnly?.(
                                'fuzz-read-only-window'
                            );
                        });
                        await applyFuzzEdit(
                            inviteeLinkedPage,
                            {
                                kind: 'outline',
                                glyph: P,
                                master: 'M1',
                                shape: pContour,
                                node: 1,
                                dx: 0,
                                dy: 3
                            },
                            { awaitCloud: false }
                        );
                        await inviteePage.waitForFunction(
                            (docId) =>
                                ((
                                    window as any
                                ).windowSync?.refusedWhileReadOnlyCount?.(
                                    docId
                                ) ?? 0) > 0,
                            pDocIdOnI,
                            { timeout: 15000 }
                        );
                        refusedQueuedCount = await inviteePage.evaluate(
                            (docId) =>
                                (
                                    window as any
                                ).windowSync?.refusedWhileReadOnlyCount?.(
                                    docId
                                ) ?? 0,
                            pDocIdOnI
                        );
                    } finally {
                        await inviteePage
                            .evaluate(() => {
                                (window as any).patchSyncEngine?.setReadOnly?.(
                                    null
                                );
                            })
                            .catch(() => {});
                    }
                    expect(
                        refusedQueuedCount,
                        'read-only linked relay: I queued L2 packet in _refusedWhileReadOnly'
                    ).toBeGreaterThan(0);
                    await waitForCloudLiveIdle(inviteePage, 120000);
                    snapshot = await checkAll(
                        'after I read-only linked packet replay',
                        { convergeTimeout: 180000 }
                    );
                    const refusedRemainingOnI = await inviteePage.evaluate(
                        (docId) =>
                            (
                                window as any
                            ).windowSync?.refusedWhileReadOnlyCount?.(docId) ??
                            0,
                        pDocIdOnI
                    );
                    expect(
                        refusedRemainingOnI,
                        'read-only linked relay: I drained _refusedWhileReadOnly cleanly'
                    ).toBe(0);
                    expect(
                        (snapshot.glyphs[P] as any).M1.shapes[pContour]
                            .nodes[1][1],
                        'read-only linked relay: L2 edit replayed into I and converged'
                    ).toBe(n1YBefore - 4);
                    step++;
                }
            }

            // ── Phase 3e: transient HTTP 503 / 429 on /live publish & catch-up ─
            // Injects 2 transient 503s on O2's POST /live and 2 transient 429s
            // on I's GET /live during a 3-edit concurrent burst; retries must
            // converge cleanly with zero WAL leftovers and zero broken docs.
            {
                const o2Page = windows[2].page;
                let o2Post503Left = 2;
                let iGet429Left = 2;
                const isBenignRouteError = (err: unknown) => {
                    const msg =
                        err instanceof Error ? err.message : String(err);
                    return /Route is already handled|Target page, context or browser has been closed|Request is already handled/i.test(
                        msg
                    );
                };
                const o2RouteHandler = async (route: any) => {
                    try {
                        if (
                            route.request().method() === 'POST' &&
                            o2Post503Left > 0
                        ) {
                            o2Post503Left -= 1;
                            await route.fulfill({
                                status: 503,
                                contentType: 'application/json',
                                body: JSON.stringify({
                                    code: 'tail_full',
                                    retryable: true
                                })
                            });
                            return;
                        }
                        await route.fallback();
                    } catch (err) {
                        if (!isBenignRouteError(err)) {
                            throw err;
                        }
                    }
                };
                const iRouteHandler = async (route: any) => {
                    try {
                        if (
                            route.request().method() === 'GET' &&
                            iGet429Left > 0
                        ) {
                            iGet429Left -= 1;
                            await route.fulfill({
                                status: 429,
                                contentType: 'application/json',
                                body: JSON.stringify({
                                    code: 'rate_limited',
                                    retryable: true
                                })
                            });
                            return;
                        }
                        await route.fallback();
                    } catch (err) {
                        if (!isBenignRouteError(err)) {
                            throw err;
                        }
                    }
                };
                record('transient HTTP 503/429 burst');
                let transientHttpSnapshot: FuzzSnapshot;
                try {
                    await o2Page.route('**/live*', o2RouteHandler);
                    await inviteePage.route('**/live*', iRouteHandler);
                    const faultPlan: Array<[FuzzWindow, FuzzEdit]> = [
                        [windows[2], outlineEdit('a')],
                        [windows[0], outlineEdit(P)],
                        [windows[3], kernEdit()]
                    ];
                    await Promise.all(
                        faultPlan.map(([win, edit]) =>
                            applyFuzzEdit(win.page, edit, {
                                awaitCloud: false
                            })
                        )
                    );
                    await waitForCloudLiveIdle(o2Page, 120000);
                    transientHttpSnapshot = await converge(
                        'after transient HTTP 503/429',
                        180000
                    );
                } finally {
                    await o2Page
                        .unroute('**/live*', o2RouteHandler)
                        .catch(() => {});
                    await inviteePage
                        .unroute('**/live*', iRouteHandler)
                        .catch(() => {});
                }
                snapshot = await checkAll('after transient HTTP 503/429', {
                    convergedSnapshot: transientHttpSnapshot
                });
                const o2Pending = await o2Page.evaluate(
                    () =>
                        (window as any).cloudPlugin?._liveSession
                            ?.pendingSyncCount ?? 0
                );
                expect(
                    o2Pending,
                    'transient HTTP 503/429: O2 WAL drained cleanly'
                ).toBe(0);
                step++;
            }

            // ── Phase 3e-rebaseline: HTTP 409 rebaseline_required + /state 503/401 + /live 401/403 + abort ─
            // Injects 1 transient 401 + 2 transient 409 { code: 'rebaseline_required' }
            // on I's GET /live paired with 1 transient 503 + 1 transient 401 on
            // I's GET /state (exercising applyCertifiedCheckpoint retry without
            // advancing afterLogId + _withAuthRetry on both GET /live and GET
            // /state), plus 1 transient 401, 1 transport-level abort, and 1
            // transient 403 on O2's POST /live (exercising _refreshCredentialsOnce
            // on 401 & 403 + network retry).
            {
                const o2Page = windows[2].page;
                let o2Post401Left = 1;
                let o2PostAbortLeft = 1;
                let o2Post403Left = 1;
                let iGet401Left = 1;
                let iGet409Left = 2;
                let iState503Left = 1;
                let iState401Left = 1;
                const isBenignRouteError = (err: unknown) => {
                    const msg =
                        err instanceof Error ? err.message : String(err);
                    return /Route is already handled|Target page, context or browser has been closed|Request is already handled/i.test(
                        msg
                    );
                };
                const o2AuthHandler = async (route: any) => {
                    try {
                        if (route.request().method() === 'POST') {
                            if (o2Post401Left > 0) {
                                o2Post401Left -= 1;
                                await route.fulfill({
                                    status: 401,
                                    contentType: 'application/json',
                                    body: JSON.stringify({
                                        error: 'Room token expired'
                                    })
                                });
                                return;
                            }
                            if (o2PostAbortLeft > 0) {
                                o2PostAbortLeft -= 1;
                                await route.abort('failed');
                                return;
                            }
                            if (o2Post403Left > 0) {
                                o2Post403Left -= 1;
                                await route.fulfill({
                                    status: 403,
                                    contentType: 'application/json',
                                    body: JSON.stringify({
                                        error: 'Stale room access epoch'
                                    })
                                });
                                return;
                            }
                        }
                        await route.fallback();
                    } catch (err) {
                        if (!isBenignRouteError(err)) {
                            throw err;
                        }
                    }
                };
                const iRebaselineHandler = async (route: any) => {
                    try {
                        if (route.request().method() === 'GET') {
                            if (iGet401Left > 0) {
                                iGet401Left -= 1;
                                await route.fulfill({
                                    status: 401,
                                    contentType: 'application/json',
                                    body: JSON.stringify({
                                        error: 'Room token expired'
                                    })
                                });
                                return;
                            }
                            if (iGet409Left > 0) {
                                iGet409Left -= 1;
                                await route.fulfill({
                                    status: 409,
                                    contentType: 'application/json',
                                    body: JSON.stringify({
                                        code: 'rebaseline_required',
                                        error: 'rebaseline required'
                                    })
                                });
                                return;
                            }
                        }
                        await route.fallback();
                    } catch (err) {
                        if (!isBenignRouteError(err)) {
                            throw err;
                        }
                    }
                };
                const iState503Handler = async (route: any) => {
                    try {
                        if (route.request().method() === 'GET') {
                            if (iState503Left > 0) {
                                iState503Left -= 1;
                                await route.fulfill({
                                    status: 503,
                                    contentType: 'application/json',
                                    body: JSON.stringify({
                                        code: 'tail_full',
                                        retryable: true
                                    })
                                });
                                return;
                            }
                            if (iState401Left > 0) {
                                iState401Left -= 1;
                                await route.fulfill({
                                    status: 401,
                                    contentType: 'application/json',
                                    body: JSON.stringify({
                                        error: 'Room token expired'
                                    })
                                });
                                return;
                            }
                        }
                        await route.fallback();
                    } catch (err) {
                        if (!isBenignRouteError(err)) {
                            throw err;
                        }
                    }
                };
                record(
                    'transient HTTP 409 rebaseline_required + /state 503/401 + /live 401/403 + abort'
                );
                // Keep O2's active WS on 'a' so direct edits to non-active
                // 'beh-ar' ALWAYS route through CloudLiveSession's HTTP outbox
                // (POST /live), independent of Phase 1 random edits/alignment.
                await openFuzzGlyph(o2Page, 'a', FUZZ_STATIONS[0].id);
                const commitNonActiveHttpEdit = async (
                    page: Page,
                    dw: number
                ) => {
                    const committed = await page.evaluate((deltaWidth) => {
                        const w = window as any;
                        const bridge = w.patchSyncEngine;
                        const drawing = w.currentFontModel
                            ?.findGlyph?.('beh-ar')
                            ?.findDrawingById?.('M1');
                        if (!bridge || !drawing) {
                            return false;
                        }
                        bridge.beginTransaction(
                            'Fuzz HTTP outbox width edit',
                            null,
                            {
                                compileChangeSource: 'keyboard-sidebearing',
                                compileEditType: null
                            }
                        );
                        try {
                            drawing.width = (drawing.width ?? 0) + deltaWidth;
                        } finally {
                            bridge.endTransaction();
                        }
                        return true;
                    }, dw);
                    expect(
                        committed,
                        'HTTP 409/401/403: committed non-active beh-ar edit for HTTP POST /live'
                    ).toBe(true);
                };
                let httpRebaseSnapshot: FuzzSnapshot;
                try {
                    await o2Page.route('**/live*', o2AuthHandler);
                    await inviteePage.route('**/live*', iRebaselineHandler);
                    await inviteePage.route('**/state*', iState503Handler);
                    const rebaselinePlan: Array<[FuzzWindow, FuzzEdit]> = [
                        [windows[0], outlineEdit(P)],
                        [windows[3], outlineEdit('l')]
                    ];
                    await Promise.all([
                        commitNonActiveHttpEdit(o2Page, 5),
                        ...rebaselinePlan.map(([win, edit]) =>
                            applyFuzzEdit(win.page, edit, {
                                awaitCloud: false
                            })
                        )
                    ]);
                    await waitForCloudLiveIdle(o2Page, 120000);
                    httpRebaseSnapshot = await converge(
                        'after HTTP 409 rebaseline_required + /state 503/401 + /live 401/403 + abort',
                        180000
                    );
                } finally {
                    await o2Page
                        .unroute('**/live*', o2AuthHandler)
                        .catch(() => {});
                    await inviteePage
                        .unroute('**/live*', iRebaselineHandler)
                        .catch(() => {});
                    await inviteePage
                        .unroute('**/state*', iState503Handler)
                        .catch(() => {});
                }
                snapshot = await checkAll(
                    'after HTTP 409 rebaseline_required + /state 503/401 + /live 401/403 + abort',
                    { convergedSnapshot: httpRebaseSnapshot }
                );
                const o2PendingRebase = await o2Page.evaluate(() => {
                    const session = (window as any).cloudPlugin?._liveSession;
                    let httpOutboxCount = 0;
                    const states: Map<string, any> | undefined =
                        session?._transportStates;
                    if (states) {
                        for (const st of states.values()) {
                            const ob =
                                st?.kind === 'http'
                                    ? st.outbox
                                    : st?.pendingOutbox;
                            if (ob) {
                                httpOutboxCount += 1;
                            }
                        }
                    }
                    return {
                        pendingSyncCount: session?.pendingSyncCount ?? 0,
                        httpOutboxCount
                    };
                });
                expect(
                    o2Post401Left,
                    'HTTP 409/401/403: O2 POST /live 401 fault actually fired'
                ).toBe(0);
                expect(
                    o2PostAbortLeft,
                    'HTTP 409/401/403: O2 POST /live abort fault actually fired'
                ).toBe(0);
                expect(
                    o2Post403Left,
                    'HTTP 409/401/403: O2 POST /live 403 fault actually fired'
                ).toBe(0);
                expect(
                    iGet401Left,
                    'HTTP 409/401/403: I GET /live 401 fault actually fired'
                ).toBe(0);
                expect(
                    iGet409Left,
                    'HTTP 409/401/403: I GET /live 409 rebaseline_required faults actually fired'
                ).toBe(0);
                expect(
                    iState503Left,
                    'HTTP 409/401/403: I GET /state 503 fault actually fired'
                ).toBe(0);
                expect(
                    iState401Left,
                    'HTTP 409/401/403: I GET /state 401 fault actually fired'
                ).toBe(0);
                expect(
                    o2PendingRebase.pendingSyncCount,
                    'HTTP 409/401/403: O2 WAL drained cleanly'
                ).toBe(0);
                expect(
                    o2PendingRebase.httpOutboxCount,
                    'HTTP 409/401/403: O2 HTTP outboxes drained cleanly without stalling'
                ).toBe(0);
                // Verify offline-backed-off HTTP outbox wakes immediately on
                // reconnect/online instead of stalling the ready barrier.
                record(
                    'offline HTTP-outbox wake: O2 edits non-active beh-ar offline until outbox retryTimer arms, then reconnects'
                );
                await ownerSecondContext.setOffline(true);
                try {
                    await commitNonActiveHttpEdit(o2Page, -5);
                    await o2Page
                        .waitForFunction(
                            () => {
                                const states: Map<string, any> | undefined = (
                                    window as any
                                ).cloudPlugin?._liveSession?._transportStates;
                                if (!states) return false;
                                for (const st of states.values()) {
                                    const ob =
                                        st?.kind === 'http'
                                            ? st.outbox
                                            : st?.pendingOutbox;
                                    if (ob?.phase?.kind === 'retry-waiting') {
                                        return true;
                                    }
                                }
                                return false;
                            },
                            undefined,
                            { timeout: 10000 }
                        )
                        .catch(() => {});
                } finally {
                    await ownerSecondContext.setOffline(false);
                }
                await waitForCloudLiveIdle(o2Page, 60000);
                snapshot = await checkAll('after offline HTTP-outbox wake', {
                    convergeTimeout: 120000
                });
                // FG-3 (Cycle 70 / CT-263): ambiguous post-apply POST /live
                // abort (server applies, response dropped -> idempotent
                // clientTransactionId retry) + mid-flight HTTP->WS
                // pendingOutbox promotion handoff on unkeyed `beh-ar`.
                {
                    record(
                        'ambiguous POST /live abort + HTTP->WS pendingOutbox promotion (FG-3): O2 on beh-ar'
                    );
                    const behArWidthBeforeFg3 = (
                        snapshot.glyphs['beh-ar'] as any
                    )?.M1?.width;
                    const behArDocIdFg3 = await o2Page.evaluate(
                        () =>
                            (
                                window as any
                            ).patchSyncEngine?.glyphDocumentIdForName?.(
                                'beh-ar'
                            ) ?? null
                    );
                    expect(
                        typeof behArDocIdFg3 === 'string' &&
                            behArDocIdFg3.startsWith('glyph:'),
                        'FG-3 (Cycle 70): resolved beh-ar document id on O2'
                    ).toBe(true);
                    const behArGlyphIdFg3 = (behArDocIdFg3 as string).slice(
                        'glyph:'.length
                    );
                    let ambiguousPostDropLeft = 1;
                    let ambiguousServerStatus = 0;
                    let holdPromotionPostLeft = 1;
                    let markPromotionPostEntered!: () => void;
                    const promotionPostEntered = new Promise<void>(
                        (resolve) => {
                            markPromotionPostEntered = resolve;
                        }
                    );
                    let releasePromotionPost!: () => void;
                    const promotionPostReleased = new Promise<void>(
                        (resolve) => {
                            releasePromotionPost = resolve;
                        }
                    );
                    const fg3BehArRouteHandler = async (route: any) => {
                        try {
                            const req = route.request();
                            const url = req.url();
                            const isBehArPost =
                                req.method() === 'POST' &&
                                (url.includes(behArGlyphIdFg3) ||
                                    url.includes(
                                        encodeURIComponent(
                                            behArDocIdFg3 as string
                                        )
                                    ));
                            if (isBehArPost && ambiguousPostDropLeft > 0) {
                                ambiguousPostDropLeft -= 1;
                                const response = await route.fetch();
                                ambiguousServerStatus = response.status();
                                await route.abort('failed');
                                return;
                            }
                            if (isBehArPost && holdPromotionPostLeft > 0) {
                                holdPromotionPostLeft -= 1;
                                markPromotionPostEntered();
                                await promotionPostReleased;
                                await route.fallback();
                                return;
                            }
                            await route.fallback();
                        } catch (err) {
                            if (!isBenignRouteError(err)) {
                                throw err;
                            }
                        }
                    };
                    try {
                        await o2Page.route('**/live*', fg3BehArRouteHandler);
                        // Part 1: ambiguous post-apply POST /live abort
                        await commitNonActiveHttpEdit(o2Page, 6);
                        await waitForCloudLiveIdle(o2Page, 60000);
                        expect(
                            ambiguousPostDropLeft,
                            'FG-3 (Cycle 70): ambiguous post-apply POST /live abort actually fired'
                        ).toBe(0);
                        expect(
                            ambiguousServerStatus,
                            'FG-3 (Cycle 70): server applied POST /live before response abort'
                        ).toBe(200);
                        const afterAmbiguous = await o2Page.evaluate(() => {
                            const s = (window as any).cloudPlugin?._liveSession;
                            return {
                                pendingSyncCount: s?.pendingSyncCount ?? 0,
                                heldStagedSize: s?._wal?._heldStaged?.size ?? 0
                            };
                        });
                        expect(
                            afterAmbiguous,
                            'FG-3 (Cycle 70): ambiguous POST /live retry drained WAL and _heldStaged cleanly'
                        ).toEqual({ pendingSyncCount: 0, heldStagedSize: 0 });
                        // Part 2: mid-flight HTTP->WS pendingOutbox promotion
                        await commitNonActiveHttpEdit(o2Page, 4);
                        await withinTime(
                            promotionPostEntered,
                            30000,
                            'FG-3 (Cycle 70): beh-ar POST /live entered in-flight hold'
                        );
                        await openFuzzGlyph(
                            o2Page,
                            'beh-ar',
                            FUZZ_STATIONS[0].id
                        );
                        await commitNonActiveHttpEdit(o2Page, 3);
                        releasePromotionPost();
                    } finally {
                        releasePromotionPost();
                        await o2Page
                            .unroute('**/live*', fg3BehArRouteHandler)
                            .catch(() => {});
                    }
                    await waitForCloudLiveIdle(o2Page, 60000);
                    snapshot = await checkAll(
                        'after FG-3 ambiguous POST /live & HTTP->WS promotion',
                        { convergeTimeout: 120000 }
                    );
                    const o2Fg3State = await o2Page.evaluate(() => {
                        const s = (window as any).cloudPlugin?._liveSession;
                        let httpOutboxCount = 0;
                        const states: Map<string, any> | undefined =
                            s?._transportStates;
                        if (states) {
                            for (const st of states.values()) {
                                const ob =
                                    st?.kind === 'http'
                                        ? st.outbox
                                        : st?.pendingOutbox;
                                if (ob) {
                                    httpOutboxCount += 1;
                                }
                            }
                        }
                        return {
                            pendingSyncCount: s?.pendingSyncCount ?? 0,
                            httpOutboxCount,
                            heldStagedSize: s?._wal?._heldStaged?.size ?? 0
                        };
                    });
                    expect(
                        holdPromotionPostLeft,
                        'FG-3 (Cycle 70): mid-flight HTTP->WS promotion hold actually fired'
                    ).toBe(0);
                    expect(
                        o2Fg3State,
                        'FG-3 (Cycle 70): WAL, HTTP outboxes, and _heldStaged drained cleanly after HTTP->WS promotion'
                    ).toEqual({
                        pendingSyncCount: 0,
                        httpOutboxCount: 0,
                        heldStagedSize: 0
                    });
                    if (typeof behArWidthBeforeFg3 === 'number') {
                        expect(
                            (snapshot.glyphs['beh-ar'] as any)?.M1?.width,
                            'FG-3 (Cycle 70): all 3 beh-ar edits (+6, +4, +3) converged across all 5 windows'
                        ).toBe(behArWidthBeforeFg3 + 13);
                    }
                    // FG-1 (Cycle 71): WS -> HTTP `draining` timeout handoff
                    // + follower edit during `draining` (mirror of FG-3).
                    // `O2` already holds an open live WS on `beh-ar` from FG-3
                    // Part 2; stub `_ws.send` to drop outbound frames so the
                    // `+5` edit stays unacked, switch away to `p` to enter
                    // `kind === 'draining'`, commit a follower `+2` edit while
                    // draining, and verify the drain timer hands off both
                    // edits cleanly to HTTP `POST /live`.
                    {
                        record(
                            'WS->HTTP draining timeout handoff + follower edit (FG-1): O2 on beh-ar'
                        );
                        const readyForDrain = await o2Page.evaluate((docId) => {
                            const s = (window as any).cloudPlugin?._liveSession;
                            const st = s?.getGlyphTransportState?.(docId);
                            return Boolean(
                                st?.kind === 'socket' &&
                                st.adapter?.isTransportSynced?.() === true &&
                                st.adapter?._ws?.readyState === WebSocket.OPEN
                            );
                        }, behArDocIdFg3 as string);
                        if (!readyForDrain) {
                            await openFuzzGlyph(
                                o2Page,
                                'beh-ar',
                                FUZZ_STATIONS[0].id
                            );
                            await waitForCloudLiveIdle(o2Page, 60000);
                        }
                        let fg1DrainPostLiveCount = 0;
                        const fg1DrainRouteHandler = async (route: any) => {
                            try {
                                const req = route.request();
                                const url = req.url();
                                if (
                                    req.method() === 'POST' &&
                                    (url.includes(behArGlyphIdFg3) ||
                                        url.includes(
                                            encodeURIComponent(
                                                behArDocIdFg3 as string
                                            )
                                        ))
                                ) {
                                    fg1DrainPostLiveCount += 1;
                                }
                                await route.fallback();
                            } catch (err) {
                                if (!isBenignRouteError(err)) {
                                    throw err;
                                }
                            }
                        };
                        try {
                            await o2Page.route(
                                '**/live*',
                                fg1DrainRouteHandler
                            );
                            const armed = await o2Page.evaluate((docId) => {
                                const w = window as any;
                                const s = w.cloudPlugin?._liveSession;
                                const st = s?.getGlyphTransportState?.(docId);
                                if (
                                    !s ||
                                    st?.kind !== 'socket' ||
                                    !st.adapter?._ws ||
                                    st.adapter._ws.readyState !== WebSocket.OPEN
                                ) {
                                    return false;
                                }
                                w.__fg1OrigDrainMs = s._glyphSocketDrainMs;
                                w.__fg1StubbedWs = st.adapter._ws;
                                w.__fg1OrigWsSend = st.adapter._ws.send;
                                s._glyphSocketDrainMs = 2000;
                                st.adapter._ws.send = () => {};
                                return true;
                            }, behArDocIdFg3 as string);
                            expect(
                                armed,
                                'FG-1 (Cycle 71): armed beh-ar live WS drop + drain timeout on O2'
                            ).toBe(true);
                            await commitNonActiveHttpEdit(o2Page, 5);
                            await expect
                                .poll(
                                    () =>
                                        o2Page.evaluate((docId) => {
                                            const s = (window as any)
                                                .cloudPlugin?._liveSession;
                                            const st =
                                                s?.getGlyphTransportState?.(
                                                    docId
                                                );
                                            const pending =
                                                s?._wal?.pendingCountFor?.(
                                                    docId
                                                ) ?? 0;
                                            const unacked =
                                                st?.kind === 'socket'
                                                    ? (st.adapter?.unacknowledgedOutboundPackets?.()
                                                          ?.length ?? 0)
                                                    : 0;
                                            return pending > 0 || unacked > 0;
                                        }, behArDocIdFg3 as string),
                                    {
                                        timeout: 10000,
                                        intervals: [25, 50, 100],
                                        message:
                                            'FG-1 (Cycle 71): beh-ar edit queued as unacked WS packet before glyph switch'
                                    }
                                )
                                .toBe(true);
                            await openFuzzGlyph(
                                o2Page,
                                'p',
                                FUZZ_STATIONS[0].id
                            );
                            const drainStateKind = await o2Page.evaluate(
                                (docId) => {
                                    const w = window as any;
                                    w.cloudPlugin?.notifyActiveEditorGlyphRoom?.();
                                    return (
                                        w.cloudPlugin?._liveSession?.getGlyphTransportState?.(
                                            docId
                                        )?.kind ?? null
                                    );
                                },
                                behArDocIdFg3 as string
                            );
                            expect(
                                drainStateKind,
                                'FG-1 (Cycle 71): switching away from unacked beh-ar entered GlyphTransportState draining'
                            ).toBe('draining');
                            await commitNonActiveHttpEdit(o2Page, 2);
                            await waitForCloudLiveIdle(o2Page, 60000);
                        } finally {
                            await o2Page
                                .evaluate(() => {
                                    const w = window as any;
                                    const s = w.cloudPlugin?._liveSession;
                                    if (
                                        s &&
                                        typeof w.__fg1OrigDrainMs === 'number'
                                    ) {
                                        s._glyphSocketDrainMs =
                                            w.__fg1OrigDrainMs;
                                    }
                                    if (
                                        w.__fg1StubbedWs &&
                                        typeof w.__fg1OrigWsSend === 'function'
                                    ) {
                                        w.__fg1StubbedWs.send =
                                            w.__fg1OrigWsSend;
                                    }
                                    delete w.__fg1OrigDrainMs;
                                    delete w.__fg1StubbedWs;
                                    delete w.__fg1OrigWsSend;
                                })
                                .catch(() => {});
                            await o2Page
                                .unroute('**/live*', fg1DrainRouteHandler)
                                .catch(() => {});
                        }
                        snapshot = await checkAll(
                            'after FG-1 WS->HTTP draining timeout handoff',
                            { convergeTimeout: 120000 }
                        );
                        const o2Fg1State = await o2Page.evaluate(() => {
                            const s = (window as any).cloudPlugin?._liveSession;
                            let httpOutboxCount = 0;
                            const states: Map<string, any> | undefined =
                                s?._transportStates;
                            if (states) {
                                for (const st of states.values()) {
                                    const ob =
                                        st?.kind === 'http'
                                            ? st.outbox
                                            : st?.pendingOutbox;
                                    if (ob) {
                                        httpOutboxCount += 1;
                                    }
                                }
                            }
                            return {
                                pendingSyncCount: s?.pendingSyncCount ?? 0,
                                httpOutboxCount,
                                heldStagedSize: s?._wal?._heldStaged?.size ?? 0
                            };
                        });
                        expect(
                            fg1DrainPostLiveCount,
                            'FG-1 (Cycle 71): draining timeout handed off unacked beh-ar edits to HTTP POST /live'
                        ).toBeGreaterThan(0);
                        expect(
                            o2Fg1State,
                            'FG-1 (Cycle 71): WAL, HTTP outboxes, and _heldStaged drained cleanly after WS->HTTP handoff'
                        ).toEqual({
                            pendingSyncCount: 0,
                            httpOutboxCount: 0,
                            heldStagedSize: 0
                        });
                        if (typeof behArWidthBeforeFg3 === 'number') {
                            expect(
                                (snapshot.glyphs['beh-ar'] as any)?.M1?.width,
                                'FG-1 (Cycle 71): WS->HTTP draining +5 and follower +2 edits converged across all 5 windows'
                            ).toBe(behArWidthBeforeFg3 + 20);
                        }
                    }
                    // FG-1 (Cycle 85 / CL-1 `f2156bba`): `GlyphTransportState`
                    // `connecting`-phase outbound capture + switch-away HTTP
                    // handoff. `O2` is currently on `p` with `beh-ar` idle;
                    // hold `beh-ar`'s WS handshake server->client frames so
                    // `_openGlyphSocket` stays in `kind === 'connecting'`,
                    // commit a `+5` width edit on `beh-ar/M1` while connecting
                    // (verifying `_registerOutboundHook()` captures it), switch
                    // away back to `p` while still connecting, then release the
                    // handshake so `_openGlyphSocket` enters its `!desired`
                    // branch and hands `closingUnacked` off to HTTP `POST /live`.
                    {
                        record(
                            'connecting-phase outbound capture + switch-away HTTP handoff (FG-1 / CL-1): O2 on beh-ar'
                        );
                        let holdConnectingWs = true;
                        let connectingWsHeld = true;
                        let connectingWsOpened = false;
                        let releaseConnectingWs: (() => void) | null = null;
                        let fg1ConnectingPostLiveCount = 0;
                        const fg1ConnectingLiveRouteHandler = async (
                            route: any
                        ) => {
                            try {
                                const req = route.request();
                                const url = req.url();
                                if (
                                    req.method() === 'POST' &&
                                    (url.includes(behArGlyphIdFg3) ||
                                        url.includes(
                                            encodeURIComponent(
                                                behArDocIdFg3 as string
                                            )
                                        ))
                                ) {
                                    fg1ConnectingPostLiveCount += 1;
                                }
                                await route.fallback();
                            } catch (err) {
                                if (!isBenignRouteError(err)) {
                                    throw err;
                                }
                            }
                        };
                        await o2Page.routeWebSocket(
                            (url) =>
                                holdConnectingWs &&
                                (url.href.includes(behArGlyphIdFg3) ||
                                    url.href.includes(
                                        encodeURIComponent(
                                            behArDocIdFg3 as string
                                        )
                                    )),
                            (ws) => {
                                connectingWsOpened = true;
                                const server = ws.connectToServer();
                                const bufferedServerFrames: Array<
                                    string | Buffer
                                > = [];
                                const flushBufferedServerFrames = () => {
                                    if (!connectingWsHeld) {
                                        return;
                                    }
                                    connectingWsHeld = false;
                                    while (bufferedServerFrames.length > 0) {
                                        const frame =
                                            bufferedServerFrames.shift()!;
                                        try {
                                            ws.send(frame);
                                        } catch {
                                            // Socket may already be closing.
                                        }
                                    }
                                };
                                releaseConnectingWs = flushBufferedServerFrames;
                                server.onMessage((msg) => {
                                    if (connectingWsHeld) {
                                        bufferedServerFrames.push(msg);
                                        return;
                                    }
                                    try {
                                        ws.send(msg);
                                    } catch {
                                        // Socket may already be closing.
                                    }
                                });
                            }
                        );
                        try {
                            await o2Page.route(
                                '**/live*',
                                fg1ConnectingLiveRouteHandler
                            );
                            await openFuzzGlyph(
                                o2Page,
                                'beh-ar',
                                FUZZ_STATIONS[0].id
                            );
                            await o2Page.evaluate(() => {
                                (
                                    window as any
                                ).cloudPlugin?.notifyActiveEditorGlyphRoom?.();
                            });
                            await expect
                                .poll(
                                    async () => {
                                        const isUnsyncedSocket =
                                            await o2Page.evaluate((docId) => {
                                                const st = (
                                                    window as any
                                                ).cloudPlugin?._liveSession?.getGlyphTransportState?.(
                                                    docId
                                                );
                                                return (
                                                    st?.kind === 'socket' &&
                                                    st.adapter?.isTransportSynced?.() ===
                                                        false
                                                );
                                            }, behArDocIdFg3 as string);
                                        return (
                                            connectingWsOpened &&
                                            isUnsyncedSocket
                                        );
                                    },
                                    {
                                        timeout: 15000,
                                        intervals: [25, 50, 100],
                                        message:
                                            'FG-1 (Cycle 85 / CL-1): O2 beh-ar entered unsynced glyph socket with held WS handshake'
                                    }
                                )
                                .toBe(true);
                            await commitNonActiveHttpEdit(o2Page, 5);
                            await expect
                                .poll(
                                    () =>
                                        o2Page.evaluate((docId) => {
                                            const s = (window as any)
                                                .cloudPlugin?._liveSession;
                                            const st =
                                                s?.getGlyphTransportState?.(
                                                    docId
                                                );
                                            const unacked =
                                                st?.kind === 'socket'
                                                    ? (st.adapter?.unacknowledgedOutboundPackets?.()
                                                          ?.length ?? 0)
                                                    : 0;
                                            return (
                                                st?.kind === 'socket' &&
                                                st.adapter?.isTransportSynced?.() ===
                                                    false &&
                                                unacked > 0
                                            );
                                        }, behArDocIdFg3 as string),
                                    {
                                        timeout: 10000,
                                        intervals: [25, 50, 100],
                                        message:
                                            'FG-1 (Cycle 85 / CL-1): unsynced glyph socket captured >= 1 unacked beh-ar outbound packet before handshake'
                                    }
                                )
                                .toBe(true);
                            await openFuzzGlyph(
                                o2Page,
                                'p',
                                FUZZ_STATIONS[0].id
                            );
                            await o2Page.evaluate(() => {
                                (
                                    window as any
                                ).cloudPlugin?.notifyActiveEditorGlyphRoom?.();
                            });
                            releaseConnectingWs?.();
                            holdConnectingWs = false;
                            await waitForCloudLiveIdle(o2Page, 60000);
                        } finally {
                            holdConnectingWs = false;
                            releaseConnectingWs?.();
                            await o2Page
                                .unroute(
                                    '**/live*',
                                    fg1ConnectingLiveRouteHandler
                                )
                                .catch(() => {});
                        }
                        snapshot = await checkAll(
                            'after FG-1 connecting->HTTP switch-away handoff',
                            { convergeTimeout: 120000 }
                        );
                        const o2ConnectingState = await o2Page.evaluate(() => {
                            const s = (window as any).cloudPlugin?._liveSession;
                            let httpOutboxCount = 0;
                            const states: Map<string, any> | undefined =
                                s?._transportStates;
                            if (states) {
                                for (const st of states.values()) {
                                    const ob =
                                        st?.kind === 'http'
                                            ? st.outbox
                                            : st?.pendingOutbox;
                                    if (ob) {
                                        httpOutboxCount += 1;
                                    }
                                }
                            }
                            return {
                                pendingSyncCount: s?.pendingSyncCount ?? 0,
                                httpOutboxCount,
                                heldStagedSize: s?._wal?._heldStaged?.size ?? 0
                            };
                        });
                        expect(
                            fg1ConnectingPostLiveCount,
                            'FG-1 (Cycle 85 / CL-1): switch-away during connecting handed off unacked beh-ar edit to HTTP POST /live'
                        ).toBeGreaterThan(0);
                        expect(
                            o2ConnectingState,
                            'FG-1 (Cycle 85 / CL-1): WAL, HTTP outboxes, and _heldStaged drained cleanly after connecting->HTTP handoff'
                        ).toEqual({
                            pendingSyncCount: 0,
                            httpOutboxCount: 0,
                            heldStagedSize: 0
                        });
                        if (typeof behArWidthBeforeFg3 === 'number') {
                            expect(
                                (snapshot.glyphs['beh-ar'] as any)?.M1?.width,
                                'FG-1 (Cycle 85 / CL-1): connecting-phase +5 beh-ar edit converged across all 5 windows'
                            ).toBe(behArWidthBeforeFg3 + 25);
                        }
                    }
                }
                // FG-3: staggered 401s across 3 concurrent glyph GET /live
                // catch-up calls must coalesce to at most 1 `/api/room-token`
                // refresh via `staleToken` check in `_refreshCredentialsOnce`.
                record(
                    'staggered concurrent 401s (FG-3): 3 concurrent glyph GET /live catch-ups on I trigger at most 1 /api/room-token refresh'
                );
                await openFuzzGlyph(inviteePage, 'a', FUZZ_STATIONS[0].id);
                const staggerTargets = await inviteePage.evaluate(() => {
                    const w = window as any;
                    const bridge = w.patchSyncEngine;
                    const session = w.cloudPlugin?._liveSession;
                    const candidates = ['l', 'n', 'm', 'o', 'p', 'q'];
                    const selected: Array<{
                        docId: string;
                        glyphId: string;
                    }> = [];
                    for (const name of candidates) {
                        const docId = bridge?.glyphDocumentIdForName?.(name);
                        const st = session?.getGlyphTransportState?.(docId);
                        const hasAdapter =
                            !!st &&
                            (st.kind === 'socket' ||
                                st.kind === 'draining' ||
                                st.kind === 'connecting') &&
                            !!st.adapter;
                        if (
                            typeof docId === 'string' &&
                            docId.startsWith('glyph:') &&
                            !hasAdapter
                        ) {
                            selected.push({
                                docId,
                                glyphId: docId.slice('glyph:'.length)
                            });
                            if (selected.length === 3) {
                                break;
                            }
                        }
                    }
                    return selected;
                });
                expect(
                    staggerTargets.length,
                    'FG-3: found 3 non-active HTTP catch-up glyph shards on I'
                ).toBe(3);
                let iStagger401Left = staggerTargets.length;
                let iStaggerTokenCalls = 0;
                const staggeredHitGlyphIds = new Set<string>();
                const iStaggerTokenHandler = async (route: any) => {
                    try {
                        if (route.request().method() !== 'OPTIONS') {
                            iStaggerTokenCalls += 1;
                        }
                        await route.fallback();
                    } catch (err) {
                        if (!isBenignRouteError(err)) {
                            throw err;
                        }
                    }
                };
                const iStagger401Handler = async (route: any) => {
                    try {
                        if (route.request().method() === 'GET') {
                            const url = route.request().url();
                            const matched = staggerTargets.find(
                                (t) =>
                                    !staggeredHitGlyphIds.has(t.glyphId) &&
                                    (url.includes(t.glyphId) ||
                                        url.includes(
                                            encodeURIComponent(t.docId)
                                        ))
                            );
                            if (matched && iStagger401Left > 0) {
                                staggeredHitGlyphIds.add(matched.glyphId);
                                const order =
                                    staggerTargets.length - iStagger401Left;
                                iStagger401Left -= 1;
                                if (order > 0) {
                                    await new Promise((r) =>
                                        setTimeout(r, order * 40)
                                    );
                                }
                                await route.fulfill({
                                    status: 401,
                                    contentType: 'application/json',
                                    body: JSON.stringify({
                                        error: 'Room token expired'
                                    })
                                });
                                return;
                            }
                        }
                        await route.fallback();
                    } catch (err) {
                        if (!isBenignRouteError(err)) {
                            throw err;
                        }
                    }
                };
                try {
                    await inviteePage.route(
                        '**/api/cloud/assets/*/room-token*',
                        iStaggerTokenHandler
                    );
                    await inviteePage.route('**/live*', iStagger401Handler);
                    const caughtUp = await inviteePage.evaluate(
                        async (docIds) => {
                            const session = (window as any).cloudPlugin
                                ?._liveSession;
                            return await session?.catchUpDocuments?.(docIds, {
                                includeLiveDocuments: false,
                                matchCoreRevision: false
                            });
                        },
                        staggerTargets.map((t) => t.docId)
                    );
                    expect(
                        Array.isArray(caughtUp) ? caughtUp.length : 0,
                        'FG-3: all 3 concurrent glyph catch-ups recovered after staggered 401s'
                    ).toBe(3);
                } finally {
                    await inviteePage
                        .unroute('**/live*', iStagger401Handler)
                        .catch(() => {});
                    await inviteePage
                        .unroute(
                            '**/api/cloud/assets/*/room-token*',
                            iStaggerTokenHandler
                        )
                        .catch(() => {});
                }
                expect(
                    iStagger401Left,
                    'FG-3: all 3 concurrent glyph GET /live requests hit staggered 401s'
                ).toBe(0);
                expect(
                    iStaggerTokenCalls,
                    'FG-3: staggered 401s across 3 concurrent glyph catch-ups triggered at most 1 /api/room-token refresh'
                ).toBeLessThanOrEqual(1);
                expect(
                    iStaggerTokenCalls,
                    'FG-3: staggered 401s triggered at least 1 /api/room-token refresh'
                ).toBeGreaterThanOrEqual(1);
                step++;
            }

            // ── Phase 3f: real sparse eviction + remote cascade + re-hydration ─
            // Runs on O2 (no linked peer so unloadCleanGlyphDocuments actually
            // unloads): explicitly activates sparse residency keeping only
            // l/n/m/.notdef, asserts idieresis and dieresiscomb (neither has
            // local undo history or cascades from a/o on O2 since Phase 3c
            // reopen) are evicted (non-resident), edits p and dieresiscomb
            // (cascading into adieresis/odieresis/idieresis) on M, then
            // re-hydrates O2 and verifies full 5-window convergence.
            {
                const o2Page = windows[2].page;
                const sparseTombName = 'fuzz.sparse_tomb';
                const sparseRenFrom = 'fuzz.sparse_ren1';
                const sparseRenTo = 'fuzz.sparse_ren2';
                const qWidthBeforeSparse = (snapshot.glyphs['q'] as any)?.M1
                    ?.width as number | undefined;
                record(
                    'sparse eviction: O2 commits q/M1 width edit and M adds temp glyphs for sparse tombstone/rename check'
                );
                await applyFuzzEdit(o2Page, {
                    kind: 'width',
                    glyph: 'q',
                    master: 'M1',
                    dw: 9
                });
                const sparseTempIds = await mainPage.evaluate(
                    async ({ tombName, renFrom }) => {
                        const w = window as any;
                        const font = w.currentFontModel;
                        const bridge = w.patchSyncEngine;
                        const addWithBox = (name: string, width: number) => {
                            font.addGlyph(name, 'Base');
                            bridge.beginTransaction(
                                `Setup ${name} for sparse tombstone/rename check`,
                                null,
                                {
                                    compileChangeSource: 'outline-drag',
                                    compileEditType: null
                                }
                            );
                            try {
                                const g = font.findGlyph(name);
                                for (const drawing of g?.drawings ?? []) {
                                    drawing.width = width;
                                    const path = drawing.addPath(true);
                                    path.appendNode(40, 0, 'Line', false);
                                    path.appendNode(
                                        Math.max(120, width - 40),
                                        0,
                                        'Line',
                                        false
                                    );
                                    path.appendNode(
                                        Math.max(120, width - 40),
                                        500,
                                        'Line',
                                        false
                                    );
                                    path.appendNode(40, 500, 'Line', false);
                                }
                            } finally {
                                bridge.endTransaction();
                            }
                        };
                        addWithBox(tombName, 410);
                        addWithBox(renFrom, 420);
                        await bridge.waitForPendingCloudCommits?.();
                        const strip = (docId: unknown) =>
                            typeof docId === 'string' &&
                            docId.startsWith('glyph:')
                                ? docId.slice('glyph:'.length)
                                : null;
                        return {
                            tombGlyphId1: strip(
                                bridge?.glyphDocumentIdForName?.(tombName)
                            ),
                            renGlyphId: strip(
                                bridge?.glyphDocumentIdForName?.(renFrom)
                            )
                        };
                    },
                    { tombName: sparseTombName, renFrom: sparseRenFrom }
                );
                expect(
                    sparseTempIds.tombGlyphId1,
                    'sparse tombstone/rename (FG-1): resolved initial fuzz.sparse_tomb glyph id'
                ).toBeTruthy();
                expect(
                    sparseTempIds.renGlyphId,
                    'sparse tombstone/rename (FG-1): resolved initial fuzz.sparse_ren1 glyph id'
                ).toBeTruthy();
                await converge('before O2 sparse eviction', 90000);
                record(
                    'sparse eviction: O2 evicts idieresis, dieresiscomb, fuzz.sparse_tomb, and fuzz.sparse_ren1 in sparse mode'
                );
                try {
                    await openFuzzGlyph(o2Page, 'reh-ar', FUZZ_STATIONS[0].id);
                    const eviction = await o2Page.evaluate(
                        async ({ tombName, renFrom }) => {
                            const w = window as any;
                            const editor = w.glyphCanvas?.textRunEditor;
                            if (editor) {
                                editor.setTextBuffer?.('\u0631\u0627\u0628');
                                await editor.shapeText?.(true);
                                await editor.selectGlyphByIndex?.(0, true);
                            }
                            const bridge = w.patchSyncEngine;
                            const keepNames = [
                                '.notdef',
                                'reh-ar',
                                'alef-ar',
                                'beh-ar'
                            ];
                            const keepIds = keepNames
                                .map((name) =>
                                    bridge
                                        ?.glyphDocumentIdForName?.(name)
                                        ?.replace(/^glyph:/, '')
                                )
                                .filter(Boolean);
                            const compDocId =
                                bridge?.glyphDocumentIdForName?.('idieresis');
                            const markDocId =
                                bridge?.glyphDocumentIdForName?.(
                                    'dieresiscomb'
                                );
                            const qDocId =
                                bridge?.glyphDocumentIdForName?.('q');
                            const tombDocId =
                                bridge?.glyphDocumentIdForName?.(tombName);
                            const renDocId =
                                bridge?.glyphDocumentIdForName?.(renFrom);
                            bridge?.beginSparseWorkingSet?.(keepIds);
                            const unloaded =
                                bridge?.unloadCleanGlyphDocuments?.(keepIds) ??
                                [];
                            const residency =
                                w.fontManager?.getGlyphResidency?.() ?? null;
                            return {
                                sparse:
                                    bridge?.hasSparseWorkingSet?.() === true,
                                unloadedCount: unloaded.length,
                                residency,
                                compResident: compDocId
                                    ? bridge?.hasResidentGlyphDocument?.(
                                          compDocId
                                      ) === true
                                    : null,
                                markResident: markDocId
                                    ? bridge?.hasResidentGlyphDocument?.(
                                          markDocId
                                      ) === true
                                    : null,
                                qResident: qDocId
                                    ? bridge?.hasResidentGlyphDocument?.(
                                          qDocId
                                      ) === true
                                    : null,
                                tombResident: tombDocId
                                    ? bridge?.hasResidentGlyphDocument?.(
                                          tombDocId
                                      ) === true
                                    : null,
                                renResident: renDocId
                                    ? bridge?.hasResidentGlyphDocument?.(
                                          renDocId
                                      ) === true
                                    : null
                            };
                        },
                        { tombName: sparseTombName, renFrom: sparseRenFrom }
                    );
                    expect(
                        eviction.sparse,
                        'sparse eviction: O2 entered sparse working set'
                    ).toBe(true);
                    expect(
                        eviction.residency &&
                            eviction.residency.resident > 0 &&
                            eviction.residency.resident <
                                eviction.residency.total,
                        'sparse eviction: getGlyphResidency reports partial residency for binary export guard'
                    ).toBe(true);
                    expect(
                        eviction.compResident,
                        'sparse eviction: idieresis is non-resident on O2'
                    ).toBe(false);
                    expect(
                        eviction.markResident,
                        'sparse eviction: dieresiscomb is non-resident on O2'
                    ).toBe(false);
                    expect(
                        eviction.tombResident,
                        'sparse tombstone/rename (FG-1): fuzz.sparse_tomb is non-resident on O2'
                    ).toBe(false);
                    expect(
                        eviction.renResident,
                        'sparse tombstone/rename (FG-1): fuzz.sparse_ren1 is non-resident on O2'
                    ).toBe(false);
                    expect(
                        eviction.qResident,
                        'sparse eviction: q with local undo history is retained by _glyphHasRetainedLocalState'
                    ).toBe(true);
                    // Sparse kerning guard (#1877.2): while automatic ligature
                    // `a_o` is evicted on O2, writing `a:o` kerning must refuse
                    // until `a_o` is hydrated (hydration runs after `onDemand`
                    // below so `dieresiscomb` and `idieresis` stay evicted for
                    // `evictedEdits` and `onDemand`).
                    const sparseKernCheck = await o2Page.evaluate(() => {
                        const w = window as any;
                        const bridge = w.patchSyncEngine;
                        const ligDocId =
                            bridge?.glyphDocumentIdForName?.('a_o');
                        const ligResidentBefore = ligDocId
                            ? bridge?.hasResidentGlyphDocument?.(ligDocId) ===
                              true
                            : false;
                        const blockersBefore: string[] =
                            bridge?.listSparseWriteBlockers?.(['a', 'o']) ?? [];
                        let blockedWhenEvicted = false;
                        if (!ligResidentBefore) {
                            try {
                                bridge.beginTransaction(
                                    'Sparse kerning guard probe',
                                    null,
                                    {
                                        compileChangeSource: 'kerning',
                                        compileEditType: 'kerning'
                                    }
                                );
                                try {
                                    const st = w.currentFontModel.stations.find(
                                        (s: any) => s.id === 'M1'
                                    );
                                    if (st) {
                                        st.kerning['a:o'] =
                                            (st.kerning['a:o'] ?? 0) - 10;
                                    }
                                } finally {
                                    bridge.endTransaction();
                                }
                            } catch {
                                blockedWhenEvicted = true;
                            }
                        }
                        return {
                            ligResidentBefore,
                            blockersBefore,
                            blockedWhenEvicted
                        };
                    });
                    if (!sparseKernCheck.ligResidentBefore) {
                        expect(
                            sparseKernCheck.blockersBefore,
                            'sparse kerning: listSparseWriteBlockers detects evicted automatic ligature a_o'
                        ).toContain('a_o');
                        expect(
                            sparseKernCheck.blockedWhenEvicted,
                            'sparse kerning: editing a:o while a_o is evicted is refused by sparse write guard'
                        ).toBe(true);
                    }
                    // FG-1: verify that when a peer (M) edits an evicted glyph
                    // (`dieresiscomb`) while O2 is sparse, O2 receives the
                    // revision-feed update yet issues ZERO `/state` or `/live`
                    // requests for it and does NOT pin it into its sparse
                    // working set; then `onDemand` hydrates it with M's edit.
                    const evictedMarkDocId = await mainPage.evaluate(
                        () =>
                            (
                                window as any
                            ).patchSyncEngine?.glyphDocumentIdForName?.(
                                'dieresiscomb'
                            ) ?? null
                    );
                    const evictedMarkGlyphId =
                        typeof evictedMarkDocId === 'string' &&
                        evictedMarkDocId.startsWith('glyph:')
                            ? evictedMarkDocId.slice('glyph:'.length)
                            : null;
                    expect(
                        evictedMarkGlyphId,
                        'sparse eviction (FG-1): resolved dieresiscomb glyph id'
                    ).toBeTruthy();
                    const evictedMarkRevBefore = await o2Page.evaluate(
                        (glyphId) => {
                            const bridge = (window as any).patchSyncEngine;
                            return (
                                bridge?.getGlyphRevisionToken?.(glyphId) ??
                                (
                                    bridge?.listGlyphRevisionTokens?.() ?? []
                                ).find((t: any) => t?.glyphId === glyphId)
                                    ?.revision ??
                                null
                            );
                        },
                        evictedMarkGlyphId!
                    );
                    const evictedMarkInfo = {
                        docId: evictedMarkDocId as string,
                        glyphId: evictedMarkGlyphId as string,
                        revBefore: evictedMarkRevBefore
                    };
                    const evictedMarkShardPath = `/shards/glyph/${encodeURIComponent(evictedMarkInfo.glyphId!)}/`;
                    const evictedMarkFetches: string[] = [];
                    const onO2EvictedRequest = (req: any) => {
                        try {
                            const url = String(req.url?.() ?? '');
                            if (
                                req.method?.() === 'GET' &&
                                url.includes(evictedMarkShardPath) &&
                                /\/(?:state|live)(?:\?|$)/.test(url)
                            ) {
                                evictedMarkFetches.push(url);
                            }
                        } catch {
                            /* ignore closed request */
                        }
                    };
                    o2Page.on('request', onO2EvictedRequest);
                    try {
                        const evictedEdits: FuzzEdit[] = [
                            outlineEdit(P),
                            anchorEdit('dieresiscomb')
                        ];
                        for (const edit of evictedEdits) {
                            record(
                                `while O2 evicted: M ${describeFuzzEdit(edit)}`
                            );
                            await applyFuzzEdit(mainPage, edit);
                        }
                        await expect
                            .poll(
                                () =>
                                    o2Page.evaluate((glyphId) => {
                                        const bridge = (window as any)
                                            .patchSyncEngine;
                                        return (
                                            bridge?.getGlyphRevisionToken?.(
                                                glyphId
                                            ) ??
                                            (
                                                bridge?.listGlyphRevisionTokens?.() ??
                                                []
                                            ).find(
                                                (t: any) =>
                                                    t?.glyphId === glyphId
                                            )?.revision ??
                                            null
                                        );
                                    }, evictedMarkInfo.glyphId!),
                                {
                                    timeout: 15000,
                                    intervals: [50, 100, 250],
                                    message:
                                        'sparse eviction (FG-1): O2 revision feed observed M edit on evicted dieresiscomb'
                                }
                            )
                            .not.toBe(evictedMarkInfo.revBefore);
                        // Brief settle so any buggy eager catch-up would fire.
                        await new Promise<void>((resolve) =>
                            setTimeout(resolve, 250)
                        );
                        const o2StillEvicted = await o2Page.evaluate(
                            ({ docId, glyphId }) => {
                                const bridge = (window as any).patchSyncEngine;
                                const workingIds: string[] =
                                    bridge?.listSparseWorkingGlyphIds?.() ?? [];
                                return {
                                    markResident:
                                        bridge?.hasResidentGlyphDocument?.(
                                            docId
                                        ) === true,
                                    inWorkingSet: workingIds.includes(glyphId)
                                };
                            },
                            {
                                docId: evictedMarkInfo.docId!,
                                glyphId: evictedMarkInfo.glyphId!
                            }
                        );
                        expect(
                            evictedMarkFetches,
                            'sparse eviction (FG-1): O2 issued zero /state or /live GETs for evicted dieresiscomb'
                        ).toEqual([]);
                        expect(
                            o2StillEvicted.markResident,
                            'sparse eviction (FG-1): dieresiscomb stayed non-resident on O2 after peer edit'
                        ).toBe(false);
                        expect(
                            o2StillEvicted.inWorkingSet,
                            'sparse eviction (FG-1): dieresiscomb was not pinned into O2 sparse working set'
                        ).toBe(false);
                    } finally {
                        o2Page.off('request', onO2EvictedRequest);
                    }
                    // Cycle 59 FG-1 (P0 sparse Rust FONT_CACHE merge coverage):
                    // while fuzz.sparse_tomb and fuzz.sparse_ren1 are evicted on
                    // O2 (still in O2's pre-eviction FONT_CACHE), M deletes &
                    // re-adds fuzz.sparse_tomb under a new glyphId (leaving a
                    // deleted tombstone for glyphId1 in glyphCatalog) and renames
                    // fuzz.sparse_ren1 -> fuzz.sparse_ren2. O2 must observe the
                    // catalog updates without eager hydration, then on-demand
                    // hydration via ensureSparseHydrationForCompile must merge
                    // into FONT_CACHE without masking the re-added glyph or
                    // resurrecting fuzz.sparse_ren1.
                    record(
                        'sparse tombstone/rename (FG-1): M deletes+re-adds fuzz.sparse_tomb and renames fuzz.sparse_ren1 -> fuzz.sparse_ren2 while evicted on O2'
                    );
                    const sparseTombMutated = await mainPage.evaluate(
                        async ({ tombName, renFrom, renTo }) => {
                            const w = window as any;
                            const font = w.currentFontModel;
                            const bridge = w.patchSyncEngine;
                            font.deleteGlyphs([tombName]);
                            font.addGlyph(tombName, 'Base');
                            bridge.beginTransaction(
                                `Re-add ${tombName} outline and width`,
                                null,
                                {
                                    compileChangeSource: 'outline-drag',
                                    compileEditType: null
                                }
                            );
                            try {
                                const g = font.findGlyph(tombName);
                                for (const drawing of g?.drawings ?? []) {
                                    drawing.width = 543;
                                    const path = drawing.addPath(true);
                                    path.appendNode(60, 0, 'Line', false);
                                    path.appendNode(480, 0, 'Line', false);
                                    path.appendNode(480, 560, 'Line', false);
                                    path.appendNode(60, 560, 'Line', false);
                                }
                            } finally {
                                bridge.endTransaction();
                            }
                            font.renameGlyphs(new Map([[renFrom, renTo]]));
                            bridge.beginTransaction(
                                `Set ${renTo} width after rename`,
                                null,
                                {
                                    compileChangeSource: 'keyboard-sidebearing',
                                    compileEditType: null
                                }
                            );
                            try {
                                const renM1 = font
                                    .findGlyph(renTo)
                                    ?.findDrawingById?.('M1');
                                if (renM1) {
                                    renM1.width = 612;
                                }
                            } finally {
                                bridge.endTransaction();
                            }
                            await bridge.waitForPendingCloudCommits?.();
                            const tombDocId2 =
                                bridge?.glyphDocumentIdForName?.(tombName);
                            return {
                                tombGlyphId2:
                                    typeof tombDocId2 === 'string' &&
                                    tombDocId2.startsWith('glyph:')
                                        ? tombDocId2.slice('glyph:'.length)
                                        : null
                            };
                        },
                        {
                            tombName: sparseTombName,
                            renFrom: sparseRenFrom,
                            renTo: sparseRenTo
                        }
                    );
                    expect(
                        sparseTombMutated.tombGlyphId2,
                        'sparse tombstone/rename (FG-1): re-added fuzz.sparse_tomb received a new glyphId'
                    ).toBeTruthy();
                    expect(
                        sparseTombMutated.tombGlyphId2,
                        'sparse tombstone/rename (FG-1): re-added glyphId2 differs from tombstoned glyphId1'
                    ).not.toBe(sparseTempIds.tombGlyphId1);
                    await expect
                        .poll(
                            () =>
                                o2Page.evaluate(
                                    ({
                                        tombId1,
                                        tombId2,
                                        tombName,
                                        renFrom,
                                        renTo
                                    }) => {
                                        const bridge = (window as any)
                                            .patchSyncEngine;
                                        const liveIds: string[] =
                                            bridge?.listLiveCatalogGlyphIds?.() ??
                                            [];
                                        return {
                                            hasTombId2:
                                                liveIds.includes(tombId2),
                                            hasTombId1:
                                                liveIds.includes(tombId1),
                                            hasTombName:
                                                bridge?.hasLiveCatalogGlyphName?.(
                                                    tombName
                                                ) === true,
                                            hasRenTo:
                                                bridge?.hasLiveCatalogGlyphName?.(
                                                    renTo
                                                ) === true,
                                            hasRenFrom:
                                                bridge?.hasLiveCatalogGlyphName?.(
                                                    renFrom
                                                ) === true
                                        };
                                    },
                                    {
                                        tombId1: sparseTempIds.tombGlyphId1!,
                                        tombId2:
                                            sparseTombMutated.tombGlyphId2!,
                                        tombName: sparseTombName,
                                        renFrom: sparseRenFrom,
                                        renTo: sparseRenTo
                                    }
                                ),
                            {
                                timeout: 15000,
                                intervals: [50, 100, 250],
                                message:
                                    'sparse tombstone/rename (FG-1): O2 catalog observed live fuzz.sparse_tomb (glyphId2) and fuzz.sparse_ren2'
                            }
                        )
                        .toEqual({
                            hasTombId2: true,
                            hasTombId1: false,
                            hasTombName: true,
                            hasRenTo: true,
                            hasRenFrom: false
                        });
                    const sparseTombHydrated = await o2Page.evaluate(
                        async ({
                            tombId2,
                            renId,
                            tombName,
                            renFrom,
                            renTo,
                            wght
                        }) => {
                            const w = window as any;
                            const bridge = w.patchSyncEngine;
                            const fm = w.fontManager;
                            const tombDocId2 = `glyph:${tombId2}`;
                            const renDocId = `glyph:${renId}`;
                            const tombResidentBefore =
                                bridge?.hasResidentGlyphDocument?.(
                                    tombDocId2
                                ) === true;
                            const renResidentBefore =
                                bridge?.hasResidentGlyphDocument?.(renDocId) ===
                                true;
                            await fm?.ensureSparseHydrationForCompile?.('', [
                                tombName,
                                renTo
                            ]);
                            await w.fontCompilation?.awaitWorkerDocumentSync?.();
                            const font = w.currentFontModel;
                            const tombGlyph = font?.findGlyph?.(tombName);
                            const renToGlyph = font?.findGlyph?.(renTo);
                            const renFromGlyph = font?.findGlyph?.(renFrom);
                            const glyphOrder: string[] =
                                bridge?.fontMap
                                    ?.get?.('glyphOrder')
                                    ?.toArray?.() ?? [];
                            const outlinesResp =
                                await w.fontCompilation?.sendMessage?.({
                                    type: 'getGlyphOutlines',
                                    glyphNames: [tombName, renTo, renFrom],
                                    location: { wght },
                                    flattenComponents: false
                                });
                            const outlines: Array<{
                                name: string;
                                width?: number;
                                shapes?: unknown[];
                            }> = JSON.parse(
                                String(outlinesResp?.outlinesJson || '[]')
                            );
                            const tombOutline = outlines.find(
                                (o) => o?.name === tombName
                            );
                            const renToOutline = outlines.find(
                                (o) => o?.name === renTo
                            );
                            const renFromOutline = outlines.find(
                                (o) => o?.name === renFrom
                            );
                            return {
                                tombResidentBefore,
                                renResidentBefore,
                                tombDocIdAfter:
                                    bridge?.glyphDocumentIdForName?.(
                                        tombName
                                    ) ?? null,
                                tombWidth:
                                    tombGlyph?.findDrawingById?.('M1')?.width ??
                                    null,
                                renToWidth:
                                    renToGlyph?.findDrawingById?.('M1')
                                        ?.width ?? null,
                                renFromPresentInModel: renFromGlyph != null,
                                orderHasTomb: glyphOrder.includes(tombName),
                                orderHasRenTo: glyphOrder.includes(renTo),
                                orderHasRenFrom: glyphOrder.includes(renFrom),
                                workerTombWidth: tombOutline?.width ?? null,
                                workerTombShapes:
                                    tombOutline?.shapes?.length ?? 0,
                                workerRenToWidth: renToOutline?.width ?? null,
                                workerRenToShapes:
                                    renToOutline?.shapes?.length ?? 0,
                                workerRenFromPresent: renFromOutline != null
                            };
                        },
                        {
                            tombId2: sparseTombMutated.tombGlyphId2!,
                            renId: sparseTempIds.renGlyphId!,
                            tombName: sparseTombName,
                            renFrom: sparseRenFrom,
                            renTo: sparseRenTo,
                            wght: FUZZ_STATIONS[0].wght
                        }
                    );
                    expect(
                        sparseTombHydrated.tombResidentBefore,
                        'sparse tombstone/rename (FG-1): re-added fuzz.sparse_tomb was not eagerly hydrated on O2'
                    ).toBe(false);
                    expect(
                        sparseTombHydrated.renResidentBefore,
                        'sparse tombstone/rename (FG-1): renamed fuzz.sparse_ren2 was not eagerly hydrated on O2'
                    ).toBe(false);
                    expect(
                        sparseTombHydrated.tombDocIdAfter,
                        'sparse tombstone/rename (FG-1): O2 hydrated re-added fuzz.sparse_tomb under glyphId2'
                    ).toBe(`glyph:${sparseTombMutated.tombGlyphId2}`);
                    expect(
                        sparseTombHydrated.tombWidth,
                        'sparse tombstone/rename (FG-1): O2 model sees re-added fuzz.sparse_tomb width 543'
                    ).toBe(543);
                    expect(
                        sparseTombHydrated.renToWidth,
                        'sparse tombstone/rename (FG-1): O2 model sees renamed fuzz.sparse_ren2 width 612'
                    ).toBe(612);
                    expect(
                        sparseTombHydrated.renFromPresentInModel,
                        'sparse tombstone/rename (FG-1): renamed-away fuzz.sparse_ren1 is absent from O2 model'
                    ).toBe(false);
                    expect(
                        sparseTombHydrated.orderHasTomb &&
                            sparseTombHydrated.orderHasRenTo &&
                            !sparseTombHydrated.orderHasRenFrom,
                        'sparse tombstone/rename (FG-1): O2 glyphOrder keeps fuzz.sparse_tomb + fuzz.sparse_ren2 and drops fuzz.sparse_ren1'
                    ).toBe(true);
                    expect(
                        sparseTombHydrated.workerTombWidth,
                        'sparse tombstone/rename (FG-1): O2 worker FONT_CACHE has re-added fuzz.sparse_tomb width 543 (not masked by tombstone)'
                    ).toBe(543);
                    expect(
                        sparseTombHydrated.workerTombShapes,
                        'sparse tombstone/rename (FG-1): O2 worker FONT_CACHE has re-added fuzz.sparse_tomb contour'
                    ).toBeGreaterThan(0);
                    expect(
                        sparseTombHydrated.workerRenToWidth,
                        'sparse tombstone/rename (FG-1): O2 worker FONT_CACHE has renamed fuzz.sparse_ren2 width 612'
                    ).toBe(612);
                    expect(
                        sparseTombHydrated.workerRenToShapes,
                        'sparse tombstone/rename (FG-1): O2 worker FONT_CACHE has renamed fuzz.sparse_ren2 contour'
                    ).toBeGreaterThan(0);
                    expect(
                        sparseTombHydrated.workerRenFromPresent,
                        'sparse tombstone/rename (FG-1): O2 worker FONT_CACHE did not resurrect renamed-away fuzz.sparse_ren1'
                    ).toBe(false);
                    // Exercise on-demand sparse hydration & sparse-rename
                    // FG-5 (part 1): while `idieresis` is evicted, hydrate base
                    // `idotless` (`purpose: 'compile'`, forward-only) and verify
                    // `listSparseWriteBlockers` cleanly refuses both a local
                    // width edit and `renameGlyphs` on `idotless` with zero
                    // mutation and zero broken documents.
                    // Settle any 250ms `_residentClosureState` timer armed by
                    // `sparse tombstone/rename (FG-1)`'s remote `font-deps` /
                    // `catalog` edits so it cannot fire mid-`FG-5` and promote
                    // `idotless` through a `purpose: 'ui'` reverse-closure pass
                    // that re-hydrates `idieresis` (FH-161).
                    await expect
                        .poll(
                            () =>
                                o2Page.evaluate(() => {
                                    const cp = (window as any).cloudPlugin;
                                    return {
                                        residentClosure:
                                            cp?._residentClosureState?.kind ??
                                            'idle',
                                        overviewHydration:
                                            cp?._overviewHydrationState?.kind ??
                                            'idle'
                                    };
                                }),
                            {
                                timeout: 10000,
                                intervals: [50, 100, 200],
                                message:
                                    'sparse eviction (FG-5): O2 resident-closure hydration settled before write-blocker check'
                            }
                        )
                        .toEqual({
                            residentClosure: 'idle',
                            overviewHydration: 'idle'
                        });
                    record(
                        'sparse eviction (FG-5): O2 verifies listSparseWriteBlockers refuses idotless edit & rename while idieresis is evicted'
                    );
                    const sparseBlockerRefusal = await o2Page.evaluate(
                        async () => {
                            const w = window as any;
                            const fm = w.fontManager;
                            const bridge = w.patchSyncEngine;
                            const font = w.currentFontModel;
                            const baseName = 'idotless';
                            const depName = 'idieresis';
                            const renamedName = 'idotless.fuzz_sparse_tmp';
                            if (!fm || !bridge || !font) {
                                return { skipped: true as const };
                            }
                            await fm.ensureSparseHydration?.({
                                glyphNames: [baseName],
                                purpose: 'compile'
                            });
                            const depDocId =
                                bridge?.glyphDocumentIdForName?.(depName) ??
                                null;
                            const depResidentBefore =
                                depDocId !== null &&
                                bridge.hasResidentGlyphDocument?.(depDocId) ===
                                    true;
                            const blockersBefore: string[] =
                                bridge.listSparseWriteBlockers?.([baseName]) ??
                                [];
                            const widthBefore = Number(
                                font
                                    .findGlyph?.(baseName)
                                    ?.findDrawingById?.('M1')?.width ?? 0
                            );
                            let editError = '';
                            try {
                                bridge.beginTransaction(
                                    'Fuzz blocked sparse base edit',
                                    null,
                                    {
                                        compileChangeSource:
                                            'keyboard-sidebearing',
                                        compileEditType: null
                                    }
                                );
                                try {
                                    const drawing = font
                                        .findGlyph?.(baseName)
                                        ?.findDrawingById?.('M1');
                                    if (drawing) {
                                        drawing.width = widthBefore + 4;
                                    }
                                } finally {
                                    bridge.endTransaction();
                                }
                            } catch (err) {
                                editError =
                                    err instanceof Error
                                        ? err.message
                                        : String(err);
                            }
                            const widthAfterBlockedEdit = Number(
                                font
                                    .findGlyph?.(baseName)
                                    ?.findDrawingById?.('M1')?.width ?? 0
                            );
                            let renameError = '';
                            try {
                                font.renameGlyphs?.(
                                    new Map([[baseName, renamedName]])
                                );
                            } catch (err) {
                                renameError =
                                    err instanceof Error
                                        ? err.message
                                        : String(err);
                            }
                            const stillHasBaseAfterBlockedRename = Boolean(
                                font.findGlyph?.(baseName)
                            );
                            const brokenAfterRefusals: string[] = (
                                w.__collabBrokenDocuments?.() ?? []
                            ).map((d: any) => String(d.documentId));
                            return {
                                skipped: false as const,
                                depResidentBefore,
                                blockersBefore,
                                widthBefore,
                                editError,
                                widthUnchanged:
                                    widthAfterBlockedEdit === widthBefore,
                                renameError,
                                stillHasBaseAfterBlockedRename,
                                brokenAfterRefusals
                            };
                        }
                    );
                    expect(
                        sparseBlockerRefusal.skipped,
                        'sparse eviction (FG-5): ran sparse write-blocker refusal check on O2'
                    ).toBe(false);
                    if (!sparseBlockerRefusal.skipped) {
                        expect(
                            sparseBlockerRefusal.depResidentBefore,
                            'sparse eviction (FG-5): idieresis evicted before write-blocker check'
                        ).toBe(false);
                        expect(
                            sparseBlockerRefusal.blockersBefore,
                            'sparse eviction (FG-5): listSparseWriteBlockers names evicted idieresis'
                        ).toContain('idieresis');
                        expect(
                            sparseBlockerRefusal.editError,
                            'sparse eviction (FG-5): local base-glyph edit refused while dependent is evicted'
                        ).toMatch(/still on the server/i);
                        expect(
                            sparseBlockerRefusal.widthUnchanged,
                            'sparse eviction (FG-5): refused base-glyph edit did not mutate width'
                        ).toBe(true);
                        expect(
                            sparseBlockerRefusal.renameError,
                            'sparse eviction (FG-5): local base-glyph rename refused while dependent is evicted'
                        ).toMatch(
                            /Renaming has to wait until the glyphs that use it are loaded/i
                        );
                        expect(
                            sparseBlockerRefusal.stillHasBaseAfterBlockedRename,
                            'sparse eviction (FG-5): refused rename kept idotless intact'
                        ).toBe(true);
                        expect(
                            sparseBlockerRefusal.brokenAfterRefusals,
                            'sparse eviction (FG-5): zero broken documents after sparse write-blocker refusals'
                        ).toEqual([]);
                    }
                    // FG-1 (Cycle 57): while `idieresis` is evicted on O2,
                    // renaming a resident glyph (`reh-ar`) to the evicted
                    // catalog glyph's name must throw a preflight collision
                    // error and leave `glyphOrder`, `catalogDoc`, and `reh-ar`
                    // untouched (with zero broken documents and zero undo-stack
                    // side effects for `sparseUndoState` below).
                    record(
                        'sparse eviction (FG-1): O2 refuses renaming resident reh-ar to evicted catalog glyph idieresis'
                    );
                    const sparseCollisionRefusal = await o2Page.evaluate(() => {
                        const w = window as any;
                        const bridge = w.patchSyncEngine;
                        const font = w.currentFontModel;
                        const sourceName = 'reh-ar';
                        const evictedName = 'idieresis';
                        if (!bridge || !font) {
                            return { skipped: true as const };
                        }
                        const readOrder = (): string[] =>
                            (
                                bridge.fontMap
                                    ?.get?.('glyphOrder')
                                    ?.toArray?.() ?? []
                            ).map(String);
                        const readLiveCatalog = (): string[] => {
                            const ids: string[] =
                                bridge.listLiveCatalogGlyphIds?.() ?? [];
                            return ids
                                .map(
                                    (id) =>
                                        `${id}:${String(bridge._catalogGlyphName?.(id) ?? '')}`
                                )
                                .sort();
                        };
                        const sourceResidentBefore = Boolean(
                            font.findGlyph?.(sourceName)
                        );
                        const evictedDocId =
                            bridge.glyphDocumentIdForName?.(evictedName) ??
                            null;
                        const evictedResidentBefore =
                            evictedDocId !== null &&
                            bridge.hasResidentGlyphDocument?.(evictedDocId) ===
                                true;
                        const orderBefore = readOrder();
                        const catalogBefore = readLiveCatalog();
                        let collisionError = '';
                        try {
                            font.renameGlyphs?.(
                                new Map([[sourceName, evictedName]])
                            );
                        } catch (err) {
                            collisionError =
                                err instanceof Error
                                    ? err.message
                                    : String(err);
                        }
                        const orderAfter = readOrder();
                        const catalogAfter = readLiveCatalog();
                        const sourceStillPresent = Boolean(
                            font.findGlyph?.(sourceName)
                        );
                        const evictedStillNonResident =
                            !font.findGlyph?.(evictedName);
                        const brokenAfterCollision: string[] = (
                            w.__collabBrokenDocuments?.() ?? []
                        ).map((d: any) => String(d.documentId));
                        return {
                            skipped: false as const,
                            sourceResidentBefore,
                            evictedResidentBefore,
                            collisionError,
                            orderBefore,
                            orderAfter,
                            catalogBefore,
                            catalogAfter,
                            sourceStillPresent,
                            evictedStillNonResident,
                            brokenAfterCollision
                        };
                    });
                    expect(
                        sparseCollisionRefusal.skipped,
                        'sparse eviction (FG-1): ran sparse catalog collision refusal check on O2'
                    ).toBe(false);
                    if (!sparseCollisionRefusal.skipped) {
                        expect(
                            sparseCollisionRefusal.sourceResidentBefore,
                            'sparse eviction (FG-1): reh-ar is resident on O2 before collision rename'
                        ).toBe(true);
                        expect(
                            sparseCollisionRefusal.evictedResidentBefore,
                            'sparse eviction (FG-1): idieresis is evicted on O2 before collision rename'
                        ).toBe(false);
                        expect(
                            sparseCollisionRefusal.collisionError,
                            'sparse eviction (FG-1): renaming resident glyph to evicted catalog glyph throws preflight collision'
                        ).toMatch(/already exists/i);
                        expect(
                            sparseCollisionRefusal.orderAfter,
                            'sparse eviction (FG-1): refused collision rename left glyphOrder untouched'
                        ).toEqual(sparseCollisionRefusal.orderBefore);
                        expect(
                            sparseCollisionRefusal.catalogAfter,
                            'sparse eviction (FG-1): refused collision rename left catalogDoc untouched'
                        ).toEqual(sparseCollisionRefusal.catalogBefore);
                        expect(
                            sparseCollisionRefusal.sourceStillPresent,
                            'sparse eviction (FG-1): refused collision rename kept reh-ar intact'
                        ).toBe(true);
                        expect(
                            sparseCollisionRefusal.evictedStillNonResident,
                            'sparse eviction (FG-1): idieresis remains non-resident after refused collision rename'
                        ).toBe(true);
                        expect(
                            sparseCollisionRefusal.brokenAfterCollision,
                            'sparse eviction (FG-1): zero broken documents after sparse catalog collision refusal'
                        ).toEqual([]);
                    }
                    // dependent hydration while O2 stays in sparse mode:
                    // `idieresis` depends on `dieresiscomb` and is evicted, so
                    // `listSparseWriteBlockers(['dieresiscomb'])` reports it
                    // before `ensureSparseHydration` hydrates both on demand.
                    // FG-5: inject 1 transient 401 + 1 transient 503 on O2's
                    // `POST **/room/*/pack*` to exercise sparse pack token
                    // refresh (`cloud-plugin.ts`) and transport retry
                    // (`cloud-adapter-shard-io.ts`).
                    let o2Pack401Left = 1;
                    let o2Pack503Left = 1;
                    const isBenignPackRouteError = (err: unknown) => {
                        const msg =
                            err instanceof Error ? err.message : String(err);
                        return /Route is already handled|Target page, context or browser has been closed|Request is already handled/i.test(
                            msg
                        );
                    };
                    const o2PackFaultHandler = async (route: any) => {
                        try {
                            if (route.request().method() === 'POST') {
                                if (o2Pack401Left > 0) {
                                    o2Pack401Left -= 1;
                                    await route.fulfill({
                                        status: 401,
                                        contentType: 'application/json',
                                        body: JSON.stringify({
                                            error: 'fuzz transient 401 on sparse pack hydrate'
                                        })
                                    });
                                    return;
                                }
                                if (o2Pack503Left > 0) {
                                    o2Pack503Left -= 1;
                                    await route.fulfill({
                                        status: 503,
                                        contentType: 'application/json',
                                        body: JSON.stringify({
                                            code: 'state_unavailable',
                                            retryable: true,
                                            error: 'fuzz transient 503 on sparse pack hydrate'
                                        })
                                    });
                                    return;
                                }
                            }
                            await route.fallback();
                        } catch (err) {
                            if (!isBenignPackRouteError(err)) {
                                throw err;
                            }
                        }
                    };
                    let onDemand: {
                        stillSparse: boolean;
                        blockersBefore: string[];
                        blockersAfter: string[];
                        compResident: boolean;
                        markResident: boolean;
                        tokenBefore: string | null;
                        tokenAfter: string | null;
                        credentialsFetchedAtBefore: number;
                        credentialsFetchedAtAfter: number;
                    };
                    await o2Page.evaluate(async () => {
                        const w = window as any;
                        const plugin = w.cloudPlugin;
                        const bridge = w.patchSyncEngine;
                        // Drain any background overview/text-mode hydration
                        // started after the preceding `reh-ar` check before
                        // installing the `/pack` fault route, and ensure
                        // `dieresiscomb` & `idieresis` are non-resident so the
                        // FG-4/FG-5 hydration below is guaranteed to issue
                        // `POST /room/*/pack`.
                        const deadline = Date.now() + 5000;
                        while (
                            plugin?._overviewHydrationState?.kind ===
                                'hydrating' &&
                            Date.now() < deadline
                        ) {
                            await plugin._overviewHydrationState.promise?.catch?.(
                                () => {}
                            );
                        }
                        const compDocId =
                            bridge?.glyphDocumentIdForName?.('idieresis');
                        const markDocId =
                            bridge?.glyphDocumentIdForName?.('dieresiscomb');
                        if (
                            (compDocId &&
                                bridge?.hasResidentGlyphDocument?.(
                                    compDocId
                                )) ||
                            (markDocId &&
                                bridge?.hasResidentGlyphDocument?.(markDocId))
                        ) {
                            await plugin?.ensureSparseHydration?.({
                                text: '',
                                glyphNames: ['reh-ar'],
                                purpose: 'compile'
                            });
                        }
                    });
                    await o2Page.route('**/room/*/pack*', o2PackFaultHandler);
                    try {
                        onDemand = await o2Page.evaluate(async () => {
                            const w = window as any;
                            const bridge = w.patchSyncEngine;
                            const session = w.cloudPlugin?._liveSession;
                            const tokenBefore: string | null =
                                typeof session?._token === 'string'
                                    ? session._token
                                    : null;
                            const credentialsFetchedAtBefore = Number(
                                session?.credentialRefreshState?.fetchedAt ?? 0
                            );
                            const blockersBefore: string[] =
                                bridge?.listSparseWriteBlockers?.([
                                    'dieresiscomb'
                                ]) ?? [];
                            await w.cloudPlugin?.ensureSparseHydration?.({
                                glyphNames: ['dieresiscomb'],
                                purpose: 'ui'
                            });
                            const tokenAfter: string | null =
                                typeof session?._token === 'string'
                                    ? session._token
                                    : null;
                            const credentialsFetchedAtAfter = Number(
                                session?.credentialRefreshState?.fetchedAt ?? 0
                            );
                            const blockersAfter: string[] =
                                bridge?.listSparseWriteBlockers?.([
                                    'dieresiscomb'
                                ]) ?? [];
                            const compDocId =
                                bridge?.glyphDocumentIdForName?.('idieresis');
                            const markDocId =
                                bridge?.glyphDocumentIdForName?.(
                                    'dieresiscomb'
                                );
                            return {
                                stillSparse:
                                    bridge?.hasSparseWorkingSet?.() === true,
                                blockersBefore,
                                blockersAfter,
                                compResident: compDocId
                                    ? bridge?.hasResidentGlyphDocument?.(
                                          compDocId
                                      ) === true
                                    : false,
                                markResident: markDocId
                                    ? bridge?.hasResidentGlyphDocument?.(
                                          markDocId
                                      ) === true
                                    : false,
                                tokenBefore,
                                tokenAfter,
                                credentialsFetchedAtBefore,
                                credentialsFetchedAtAfter
                            };
                        });
                    } finally {
                        await o2Page
                            .unroute('**/room/*/pack*', o2PackFaultHandler)
                            .catch(() => {});
                    }
                    expect(
                        o2Pack401Left,
                        'sparse eviction (FG-4): O2 POST /room/*/pack hit injected transient 401 and refreshed token'
                    ).toBe(0);
                    expect(
                        Boolean(
                            onDemand.tokenAfter &&
                            (onDemand.tokenAfter !== onDemand.tokenBefore ||
                                onDemand.credentialsFetchedAtAfter >
                                    onDemand.credentialsFetchedAtBefore)
                        ),
                        'sparse eviction (FG-4): O2 POST /room/*/pack 401 refreshed _liveSession credentials'
                    ).toBe(true);
                    expect(
                        o2Pack503Left,
                        'sparse eviction (FG-5): O2 POST /room/*/pack hit injected transient 503 and retried cleanly'
                    ).toBe(0);
                    expect(
                        onDemand.stillSparse,
                        'sparse eviction: O2 stayed sparse during on-demand hydration'
                    ).toBe(true);
                    expect(
                        onDemand.blockersBefore,
                        'sparse rename blocker detected evicted dependent idieresis'
                    ).toContain('idieresis');
                    expect(
                        onDemand.blockersAfter,
                        'sparse rename blockers cleared after on-demand hydration'
                    ).toEqual([]);
                    expect(
                        onDemand.markResident && onDemand.compResident,
                        'sparse eviction: dieresiscomb and idieresis hydrated on demand'
                    ).toBe(true);
                    const [mMarkAnchors, o2MarkAnchors] = await Promise.all([
                        mainPage.evaluate(() =>
                            (
                                (window as any).currentFontModel
                                    ?.findGlyph?.('dieresiscomb')
                                    ?.findDrawingById?.('M1')?.anchors ?? []
                            ).map((a: any) => ({
                                name: a.name,
                                x: a.x,
                                y: a.y
                            }))
                        ),
                        o2Page.evaluate(() =>
                            (
                                (window as any).currentFontModel
                                    ?.findGlyph?.('dieresiscomb')
                                    ?.findDrawingById?.('M1')?.anchors ?? []
                            ).map((a: any) => ({
                                name: a.name,
                                x: a.x,
                                y: a.y
                            }))
                        )
                    ]);
                    expect(
                        o2MarkAnchors,
                        'sparse eviction (FG-1): on-demand hydration brought M anchor edit on dieresiscomb cleanly'
                    ).toEqual(mMarkAnchors);
                    const sparseKernHydrated = await o2Page.evaluate(
                        async () => {
                            const w = window as any;
                            const bridge = w.patchSyncEngine;
                            await w.cloudPlugin?.ensureSparseHydration?.({
                                glyphNames: ['a', 'o'],
                                purpose: 'ui'
                            });
                            const ligDocIdAfter =
                                bridge?.glyphDocumentIdForName?.('a_o');
                            return ligDocIdAfter
                                ? bridge?.hasResidentGlyphDocument?.(
                                      ligDocIdAfter
                                  ) === true
                                : false;
                        }
                    );
                    expect(
                        sparseKernHydrated,
                        'sparse kerning: a_o hydrated on demand before kerning edit'
                    ).toBe(true);
                    // Undo O2's pre-eviction q/M1 width edit while O2 is STILL
                    // in sparse mode (without hydrating FUZZ_TEXT), proving
                    // history-retained glyphs undo cleanly in sparse sessions.
                    record(
                        'sparse eviction: O2 undoes pre-eviction q/M1 width edit while still sparse'
                    );
                    const sparseUndoState = await o2Page.evaluate(async () => {
                        const w = window as any;
                        const bridge = w.patchSyncEngine;
                        const undone = bridge?.undo?.(
                            'q',
                            'M1',
                            null,
                            'canvas'
                        );
                        await bridge?.waitForPendingCloudCommits?.();
                        return {
                            undone: !!undone,
                            stillSparse:
                                bridge?.hasSparseWorkingSet?.() === true,
                            qWidth: w.currentFontModel
                                ?.findGlyph?.('q')
                                ?.findDrawingById?.('M1')?.width
                        };
                    });
                    expect(
                        sparseUndoState.undone,
                        'sparse eviction: O2 undo of q/M1 succeeded while sparse'
                    ).toBe(true);
                    expect(
                        sparseUndoState.stillSparse,
                        'sparse eviction: O2 remained in sparse mode during undo'
                    ).toBe(true);
                    if (typeof qWidthBeforeSparse === 'number') {
                        expect(
                            sparseUndoState.qWidth,
                            'sparse eviction: O2 undo restored q/M1 width while sparse'
                        ).toBe(qWidthBeforeSparse);
                    }
                    // FG-5 (part 2): run AFTER `sparseUndoState` so the rename
                    // transaction never sits ahead of `q/M1` on O2's undo stack.
                    // Now that `idieresis` is hydrated, verify `idotless` is
                    // unblocked, rename it (updating `idieresis` component ref),
                    // edit width, and undo/restore cleanly.
                    if (!sparseBlockerRefusal.skipped) {
                        const widthBefore = sparseBlockerRefusal.widthBefore;
                        const sparseBlockerUnblocked = await o2Page.evaluate(
                            async (origWidth) => {
                                const w = window as any;
                                const fm = w.fontManager;
                                const bridge = w.patchSyncEngine;
                                const baseName = 'idotless';
                                const depName = 'idieresis';
                                const renamedName = 'idotless.fuzz_sparse_tmp';
                                const depDocId =
                                    bridge?.glyphDocumentIdForName?.(depName) ??
                                    null;
                                await fm.ensureSparseHydration?.({
                                    glyphNames: [baseName],
                                    purpose: 'ui'
                                });
                                // Re-read after await: `onAfterSync` rebuilds
                                // `window.currentFontModel` during hydration.
                                const font = w.currentFontModel;
                                const depResidentAfterHydrate =
                                    depDocId !== null &&
                                    bridge.hasResidentGlyphDocument?.(
                                        depDocId
                                    ) === true;
                                const blockersAfterHydrate: string[] =
                                    bridge.listSparseWriteBlockers?.([
                                        baseName
                                    ]) ?? [];
                                let renamedOk = false;
                                let depRefUpdated = false;
                                let restoredOk = false;
                                try {
                                    font.renameGlyphs?.(
                                        new Map([[baseName, renamedName]])
                                    );
                                    renamedOk = Boolean(
                                        font.findGlyph?.(renamedName) &&
                                        !font.findGlyph?.(baseName)
                                    );
                                    const depDrawing = font
                                        .findGlyph?.(depName)
                                        ?.findDrawingById?.('M1');
                                    const shapes = depDrawing?.shapes ?? [];
                                    depRefUpdated = shapes.some(
                                        (s: any) =>
                                            (s.isComponent?.()
                                                ? s.asComponent?.()?.reference
                                                : s.reference) === renamedName
                                    );
                                    bridge.beginTransaction(
                                        'Fuzz unblocked sparse base edit',
                                        null,
                                        {
                                            compileChangeSource:
                                                'keyboard-sidebearing',
                                            compileEditType: null
                                        }
                                    );
                                    try {
                                        const drawing = font
                                            .findGlyph?.(renamedName)
                                            ?.findDrawingById?.('M1');
                                        if (drawing) {
                                            drawing.width = origWidth + 4;
                                        }
                                    } finally {
                                        bridge.endTransaction();
                                    }
                                    await w.runBridgeUndoRedo?.(
                                        'undo',
                                        renamedName,
                                        renamedName,
                                        'M1',
                                        null
                                    );
                                } finally {
                                    const liveFont = w.currentFontModel ?? font;
                                    if (
                                        liveFont.findGlyph?.(renamedName) &&
                                        !liveFont.findGlyph?.(baseName)
                                    ) {
                                        liveFont.renameGlyphs?.(
                                            new Map([[renamedName, baseName]])
                                        );
                                    }
                                    const restoredDrawing = liveFont
                                        .findGlyph?.(baseName)
                                        ?.findDrawingById?.('M1');
                                    if (
                                        restoredDrawing &&
                                        Number(restoredDrawing.width) !==
                                            origWidth
                                    ) {
                                        bridge.beginTransaction(
                                            'Fuzz restore sparse base width',
                                            null,
                                            {
                                                compileChangeSource:
                                                    'keyboard-sidebearing',
                                                compileEditType: null
                                            }
                                        );
                                        try {
                                            restoredDrawing.width = origWidth;
                                        } finally {
                                            bridge.endTransaction();
                                        }
                                    }
                                    restoredOk =
                                        Boolean(
                                            liveFont.findGlyph?.(baseName)
                                        ) &&
                                        !liveFont.findGlyph?.(renamedName) &&
                                        Number(
                                            liveFont
                                                .findGlyph?.(baseName)
                                                ?.findDrawingById?.('M1')
                                                ?.width ?? -1
                                        ) === origWidth;
                                }
                                const brokenAfterUnblock: string[] = (
                                    w.__collabBrokenDocuments?.() ?? []
                                ).map((d: any) => String(d.documentId));
                                return {
                                    depResidentAfterHydrate,
                                    blockersAfterHydrate,
                                    renamedOk,
                                    depRefUpdated,
                                    restoredOk,
                                    brokenAfterUnblock
                                };
                            },
                            widthBefore
                        );
                        expect(
                            sparseBlockerUnblocked.depResidentAfterHydrate &&
                                sparseBlockerUnblocked.blockersAfterHydrate
                                    .length === 0,
                            'sparse eviction (FG-5): ensureSparseHydration unblocked idotless by hydrating idieresis'
                        ).toBe(true);
                        expect(
                            sparseBlockerUnblocked.renamedOk &&
                                sparseBlockerUnblocked.depRefUpdated &&
                                sparseBlockerUnblocked.restoredOk,
                            'sparse eviction (FG-5): unblocked rename updated idieresis component ref and restored cleanly'
                        ).toBe(true);
                        expect(
                            sparseBlockerUnblocked.brokenAfterUnblock,
                            'sparse eviction (FG-5): zero broken documents after unblocked sparse rename & edit'
                        ).toEqual([]);
                    }
                    // FG-2: hold a non-active sparse glyph's POST /live with a
                    // transient 503, shift the sparse working set away from it
                    // to trigger `unloadCleanGlyphDocuments`, assert it stays
                    // resident while its WAL/HTTP outbox is pending, then
                    // release the 503 and verify clean recovery.
                    record(
                        'sparse eviction (FG-2): O2 holds dieresiscomb POST /live with 503, shifts working set away, asserts residency retained'
                    );
                    const markDocInfo = await o2Page.evaluate(() => {
                        const bridge = (window as any).patchSyncEngine;
                        const docId =
                            bridge?.glyphDocumentIdForName?.('dieresiscomb') ??
                            null;
                        return {
                            docId,
                            glyphId:
                                typeof docId === 'string' &&
                                docId.startsWith('glyph:')
                                    ? docId.slice('glyph:'.length)
                                    : null
                        };
                    });
                    expect(
                        markDocInfo.docId && markDocInfo.glyphId,
                        'sparse eviction (FG-2): resolved dieresiscomb document id'
                    ).toBeTruthy();
                    let o2SparsePost503Left = 1;
                    let sparsePostRetryReleased = false;
                    let releaseSparsePostRetry: (() => void) | null = null;
                    const releaseSparsePostRetryPromise = new Promise<void>(
                        (resolve) => {
                            releaseSparsePostRetry = () => {
                                sparsePostRetryReleased = true;
                                resolve();
                            };
                        }
                    );
                    const o2Sparse503Handler = async (route: any) => {
                        try {
                            const url = route.request().url();
                            if (
                                route.request().method() === 'POST' &&
                                markDocInfo.glyphId &&
                                (url.includes(markDocInfo.glyphId) ||
                                    url.includes(
                                        encodeURIComponent(
                                            String(markDocInfo.docId)
                                        )
                                    ))
                            ) {
                                if (o2SparsePost503Left > 0) {
                                    o2SparsePost503Left -= 1;
                                    await route.fulfill({
                                        status: 503,
                                        contentType: 'application/json',
                                        body: JSON.stringify({
                                            code: 'validator_unavailable',
                                            retryable: true,
                                            error: 'fuzz transient 503 holding sparse glyph outbox'
                                        })
                                    });
                                    return;
                                }
                                if (!sparsePostRetryReleased) {
                                    await releaseSparsePostRetryPromise;
                                }
                            }
                            await route.fallback();
                        } catch (err) {
                            if (!isBenignPackRouteError(err)) {
                                throw err;
                            }
                        }
                    };
                    await o2Page.route('**/live*', o2Sparse503Handler);
                    try {
                        const committedSparseEdit = await o2Page.evaluate(
                            () => {
                                const w = window as any;
                                const bridge = w.patchSyncEngine;
                                const drawing = w.currentFontModel
                                    ?.findGlyph?.('dieresiscomb')
                                    ?.findDrawingById?.('M1');
                                const anchor = drawing?.anchors?.[0];
                                if (!bridge || !anchor) {
                                    return false;
                                }
                                bridge.beginTransaction(
                                    'Fuzz sparse pending outbox retention',
                                    null,
                                    {
                                        compileChangeSource: 'outline-edit',
                                        compileEditType: 'outline'
                                    }
                                );
                                try {
                                    anchor.x = (anchor.x ?? 0) + 1;
                                } finally {
                                    bridge.endTransaction();
                                }
                                return true;
                            }
                        );
                        expect(
                            committedSparseEdit,
                            'sparse eviction (FG-2): committed dieresiscomb/M1 anchor edit on O2'
                        ).toBe(true);
                        await expect
                            .poll(() => o2SparsePost503Left, {
                                timeout: 15000,
                                intervals: [50, 100, 200],
                                message:
                                    'sparse eviction (FG-2): O2 dieresiscomb POST /live hit injected 503'
                            })
                            .toBe(0);
                        const afterShiftEviction = await o2Page.evaluate(
                            async ({ docId, glyphId }) => {
                                const w = window as any;
                                const bridge = w.patchSyncEngine;
                                const session = w.cloudPlugin?._liveSession;
                                const retainedBefore: string[] | null =
                                    typeof session?.getRetainedGlyphIds ===
                                    'function'
                                        ? session.getRetainedGlyphIds()
                                        : null;
                                await w.cloudPlugin?.ensureSparseHydration?.({
                                    glyphNames: ['reh-ar', 'alef-ar', 'beh-ar'],
                                    purpose: 'ui'
                                });
                                return {
                                    retainedBefore,
                                    residentAfterShift:
                                        bridge?.hasResidentGlyphDocument?.(
                                            docId
                                        ) === true,
                                    hasGlyphId:
                                        retainedBefore === null
                                            ? null
                                            : retainedBefore.includes(glyphId)
                                };
                            },
                            {
                                docId: markDocInfo.docId!,
                                glyphId: markDocInfo.glyphId!
                            }
                        );
                        if (afterShiftEviction.hasGlyphId !== null) {
                            expect(
                                afterShiftEviction.hasGlyphId,
                                'sparse eviction (FG-2): CloudLiveSession.getRetainedGlyphIds retains glyph with pending 503-held outbox/WAL'
                            ).toBe(true);
                        }
                        expect(
                            afterShiftEviction.residentAfterShift,
                            'sparse eviction (FG-2): dieresiscomb stayed resident across working-set shift while POST /live was held by 503'
                        ).toBe(true);
                    } finally {
                        releaseSparsePostRetry?.();
                        await o2Page
                            .unroute('**/live*', o2Sparse503Handler)
                            .catch(() => {});
                    }
                    expect(
                        o2SparsePost503Left,
                        'sparse eviction (FG-2): O2 POST /live 503 fault actually fired and released'
                    ).toBe(0);
                    await waitForCloudLiveIdle(o2Page, 60000);
                    // SY-5: live decoded glyph-doc count must stay <= MAX_LIVE_GLYPH_DOCS (64)
                    // after sparse eviction & pending-write settle.
                    const sparseLiveDocCounts = await o2Page.evaluate(() => {
                        const bridge = (window as any).patchSyncEngine;
                        return {
                            liveDocs:
                                bridge?.listLiveGlyphDocumentIds?.()?.length ??
                                -1,
                            lruSize: bridge?._liveGlyphLruOrder?.size ?? -1
                        };
                    });
                    expect(
                        sparseLiveDocCounts.liveDocs,
                        'sparse eviction (SY-5): O2 live decoded glyph docs <= MAX_LIVE_GLYPH_DOCS (64) after sparse eviction'
                    ).toBeLessThanOrEqual(64);
                    expect(
                        sparseLiveDocCounts.lruSize,
                        'sparse eviction (SY-5): O2 _liveGlyphLruOrder <= MAX_LIVE_GLYPH_DOCS (64) after sparse eviction'
                    ).toBeLessThanOrEqual(64);
                    // FG-1: verify that an editing compile after sparse
                    // eviction at unchanged `changeVersion` cleanly re-hydrates
                    // the evicted glyph instead of hitting a stale
                    // `FontManager._sparseHydrationState` coverage cache.
                    const fg1Rehydrate = await o2Page.evaluate(async () => {
                        const w = window as any;
                        const fm = w.fontManager;
                        const bridge = w.patchSyncEngine;
                        const targetName = 'reh-ar';
                        const targetDocId =
                            bridge?.glyphDocumentIdForName?.(targetName) ??
                            null;
                        if (
                            !fm?.currentFont ||
                            !bridge ||
                            !targetDocId ||
                            typeof fm.ensureSparseHydrationForCompile !==
                                'function'
                        ) {
                            return { skipped: true as const };
                        }
                        const targetGlyphId = targetDocId.slice(
                            'glyph:'.length
                        );
                        // Prime coverage cache at current changeVersion.
                        await fm.ensureSparseHydrationForCompile('', [
                            targetName
                        ]);
                        const versionBefore = fm.currentFont.changeVersion;
                        const residentBefore =
                            bridge.hasResidentGlyphDocument?.(targetDocId) ===
                            true;
                        // Evict only `reh-ar` without mutating the font so
                        // `currentFont.changeVersion` stays unchanged.
                        const keepIds = (
                            bridge.listLiveGlyphDocumentIds?.() ?? []
                        )
                            .map((id: string) => id.slice('glyph:'.length))
                            .filter((id: string) => id !== targetGlyphId);
                        const workingBefore =
                            bridge._sparseWorkingGlyphIds?.has?.(
                                targetGlyphId
                            ) === true;
                        if (workingBefore) {
                            bridge._sparseWorkingGlyphIds.delete(targetGlyphId);
                        }
                        const unloaded =
                            bridge.unloadCleanGlyphDocuments?.(keepIds) ?? [];
                        const residentAfterUnload =
                            bridge.hasResidentGlyphDocument?.(targetDocId) ===
                            true;
                        const versionAfterUnload = fm.currentFont.changeVersion;
                        await fm.ensureSparseHydrationForCompile('', [
                            targetName
                        ]);
                        const residentAfterCompileHydrate =
                            bridge.hasResidentGlyphDocument?.(targetDocId) ===
                            true;
                        return {
                            skipped: false as const,
                            residentBefore,
                            unloadedTarget: unloaded.includes(targetGlyphId),
                            residentAfterUnload,
                            versionUnchanged:
                                versionAfterUnload === versionBefore,
                            residentAfterCompileHydrate
                        };
                    });
                    expect(
                        fg1Rehydrate.skipped,
                        'sparse eviction (FG-1): O2 ran unchanged-changeVersion eviction re-hydration check'
                    ).toBe(false);
                    if (!fg1Rehydrate.skipped) {
                        expect(
                            fg1Rehydrate.residentBefore,
                            'sparse eviction (FG-1): reh-ar was resident before eviction'
                        ).toBe(true);
                        expect(
                            fg1Rehydrate.unloadedTarget &&
                                !fg1Rehydrate.residentAfterUnload &&
                                fg1Rehydrate.versionUnchanged,
                            'sparse eviction (FG-1): reh-ar unloaded cleanly at unchanged changeVersion'
                        ).toBe(true);
                        expect(
                            fg1Rehydrate.residentAfterCompileHydrate,
                            'sparse eviction (FG-1): ensureSparseHydrationForCompile re-hydrated evicted reh-ar at unchanged changeVersion'
                        ).toBe(true);
                    }
                    // FG-2 (Cycle 74 / CT-271): forward-only `purpose: 'compile'`
                    // hydration for a disjoint glyph (`reh-ar`) must preserve
                    // an active `outlineEditor` glyph (`alef-ar`) in
                    // `sparseWorkingGlyphIds` so subsequent edits on `alef-ar`
                    // succeed instead of failing as read-only / sparse-hidden.
                    await o2Page.evaluate(async () => {
                        await (
                            window as any
                        ).cloudPlugin?.ensureSparseHydration?.({
                            glyphNames: ['alef-ar'],
                            purpose: 'ui'
                        });
                    });
                    await openFuzzGlyph(o2Page, 'alef-ar', FUZZ_STATIONS[0].id);
                    const fg2ActiveEditor = await o2Page.evaluate(async () => {
                        const w = window as any;
                        const bridge = w.patchSyncEngine;
                        const plugin = w.cloudPlugin;
                        const targetName = 'alef-ar';
                        const targetDocId =
                            bridge?.glyphDocumentIdForName?.(targetName) ??
                            null;
                        if (
                            !bridge ||
                            !plugin ||
                            !targetDocId ||
                            typeof plugin.ensureSparseHydration !== 'function'
                        ) {
                            return { skipped: true as const };
                        }
                        const targetGlyphId = targetDocId.slice(
                            'glyph:'.length
                        );
                        const outlineActiveBefore =
                            w.glyphCanvas?.outlineEditor?.active === true;
                        const outlineGlyphBefore =
                            w.glyphCanvas?.outlineEditor?.currentGlyphName ??
                            null;
                        const workingBefore = (
                            bridge.listSparseWorkingGlyphIds?.() ?? []
                        ).includes(targetGlyphId);
                        await plugin.ensureSparseHydration({
                            text: '',
                            glyphNames: ['reh-ar'],
                            purpose: 'compile'
                        });
                        const workingAfter = (
                            bridge.listSparseWorkingGlyphIds?.() ?? []
                        ).includes(targetGlyphId);
                        const residentAfter =
                            bridge.hasResidentGlyphDocument?.(targetDocId) ===
                            true;
                        const canMutateAfter =
                            plugin.canMutateCurrentAsset?.() === true;
                        return {
                            skipped: false as const,
                            outlineActiveBefore,
                            outlineGlyphBefore,
                            workingBefore,
                            workingAfter,
                            residentAfter,
                            canMutateAfter
                        };
                    });
                    expect(
                        fg2ActiveEditor.skipped,
                        'sparse eviction (FG-2 / CT-271): O2 ran active outlineEditor preservation check'
                    ).toBe(false);
                    if (!fg2ActiveEditor.skipped) {
                        expect(
                            fg2ActiveEditor.outlineActiveBefore &&
                                fg2ActiveEditor.outlineGlyphBefore ===
                                    'alef-ar' &&
                                fg2ActiveEditor.workingBefore,
                            'sparse eviction (FG-2 / CT-271): alef-ar was active in outlineEditor and in sparseWorkingGlyphIds before compile hydration'
                        ).toBe(true);
                        expect(
                            fg2ActiveEditor.workingAfter,
                            'sparse eviction (FG-2 / CT-271): disjoint purpose=compile hydration preserved alef-ar in listSparseWorkingGlyphIds()'
                        ).toBe(true);
                        expect(
                            fg2ActiveEditor.residentAfter,
                            'sparse eviction (FG-2 / CT-271): disjoint purpose=compile hydration kept alef-ar resident'
                        ).toBe(true);
                        expect(
                            fg2ActiveEditor.canMutateAfter,
                            'sparse eviction (FG-2 / CT-271): canMutateCurrentAsset() stayed true after disjoint purpose=compile hydration'
                        ).toBe(true);
                        const alefMasterId = FUZZ_STATIONS[0].id;
                        const readAlefWidth = (page: Page) =>
                            page.evaluate((masterId) => {
                                const font = (window as any).currentFontModel;
                                const g = font?.findGlyph?.('alef-ar');
                                return (
                                    g?.findDrawingById?.(masterId)?.width ??
                                    null
                                );
                            }, alefMasterId);
                        const alefWidthBefore = await readAlefWidth(o2Page);
                        await applyFuzzEdit(
                            o2Page,
                            {
                                kind: 'width',
                                glyph: 'alef-ar',
                                master: alefMasterId,
                                dw: 1
                            },
                            { skipOpen: true }
                        );
                        await o2Page.evaluate(async () => {
                            await (
                                window as any
                            ).patchSyncEngine?.waitForPendingCloudCommits?.();
                        });
                        if (typeof alefWidthBefore === 'number') {
                            await expect
                                .poll(
                                    async () =>
                                        Promise.all(
                                            [
                                                mainPage,
                                                linkedPage,
                                                inviteePage,
                                                inviteeLinkedPage
                                            ].map((p) => readAlefWidth(p))
                                        ),
                                    {
                                        timeout: 30000,
                                        intervals: [50, 100, 200],
                                        message:
                                            'sparse eviction (FG-2 / CT-271): alef-ar +1 width synced to all peers before undo'
                                    }
                                )
                                .toEqual([
                                    alefWidthBefore + 1,
                                    alefWidthBefore + 1,
                                    alefWidthBefore + 1,
                                    alefWidthBefore + 1
                                ]);
                        }
                        await applyFuzzEdit(
                            o2Page,
                            {
                                kind: 'undo',
                                glyph: 'alef-ar',
                                master: alefMasterId
                            },
                            { skipOpen: true }
                        );
                        await o2Page.evaluate(async () => {
                            await (
                                window as any
                            ).patchSyncEngine?.waitForPendingCloudCommits?.();
                        });
                    }

                    // FG-2 (Cycle 77 / CT-274): while O2 is in sparse mode, an
                    // unloaded glyph with an in-flight GET /state catch-up must
                    // settle cleanly without retry loops when M deletes the
                    // glyph remotely before the catch-up finishes.
                    const sparseDelCuName = `${FUZZ_NEW_GLYPH_PREFIX}sparse_del_cu`;
                    record(
                        `sparse deleted-unloaded catch-up (FG-2 / CT-274): M adds ${sparseDelCuName}, O2 holds in-flight /state catch-up while M deletes it`
                    );
                    const delCuMeta = await mainPage.evaluate(async (name) => {
                        const w = window as any;
                        const font = w.currentFontModel;
                        const bridge = w.patchSyncEngine;
                        font.addGlyph(name, 'Base');
                        bridge.beginTransaction(
                            `Add ${name} outline for CT-274 test`,
                            null,
                            {
                                compileChangeSource: 'outline-drag',
                                compileEditType: null
                            }
                        );
                        try {
                            const g = font.findGlyph(name);
                            for (const drawing of g?.drawings ?? []) {
                                drawing.width = 420;
                                const path = drawing.addPath(true);
                                path.appendNode(40, 0, 'Line', false);
                                path.appendNode(380, 0, 'Line', false);
                                path.appendNode(380, 500, 'Line', false);
                                path.appendNode(40, 500, 'Line', false);
                            }
                        } finally {
                            bridge.endTransaction();
                        }
                        await bridge.waitForPendingCloudCommits?.();
                        const docId =
                            bridge?.glyphDocumentIdForName?.(name) ?? null;
                        return {
                            docId,
                            glyphId:
                                typeof docId === 'string' &&
                                docId.startsWith('glyph:')
                                    ? docId.slice('glyph:'.length)
                                    : null
                        };
                    }, sparseDelCuName);
                    expect(
                        delCuMeta.docId && delCuMeta.glyphId,
                        'FG-2 (CT-274): M created scratch glyph with docId'
                    ).toBeTruthy();
                    if (delCuMeta.docId && delCuMeta.glyphId) {
                        const delCuDocId = delCuMeta.docId;
                        const delCuGlyphId = delCuMeta.glyphId;
                        await expect
                            .poll(
                                () =>
                                    o2Page.evaluate(
                                        ({ glyphId, name, docId }) => {
                                            const fontJson = (window as any)
                                                .patchSyncEngine?._fontJson;
                                            const catalog =
                                                fontJson?.format_specific?.[
                                                    'com.counterpunch.cloud'
                                                ]?.glyphCatalog ??
                                                fontJson?.glyphCatalog;
                                            const entry = catalog?.[glyphId];
                                            return entry &&
                                                entry.deleted !== true &&
                                                entry.name === name
                                                ? docId
                                                : null;
                                        },
                                        {
                                            glyphId: delCuGlyphId,
                                            name: sparseDelCuName,
                                            docId: delCuDocId
                                        }
                                    ),
                                {
                                    timeout: 30000,
                                    intervals: [50, 100, 200],
                                    message:
                                        'FG-2 (CT-274): O2 catalog observed scratch glyph'
                                }
                            )
                            .toBe(delCuDocId);
                        const o2ResidentBefore = await o2Page.evaluate(
                            (docId) =>
                                (
                                    window as any
                                ).patchSyncEngine?.hasResidentGlyphDocument?.(
                                    docId
                                ) === true,
                            delCuDocId
                        );
                        expect(
                            o2ResidentBefore,
                            'FG-2 (CT-274): scratch glyph starts unloaded on sparse O2'
                        ).toBe(false);

                        let delCuStateHits = 0;
                        let resolveStateSeen!: () => void;
                        const stateSeenPromise = new Promise<void>(
                            (resolve) => {
                                resolveStateSeen = resolve;
                            }
                        );
                        let releaseState!: () => void;
                        const releaseStatePromise = new Promise<void>(
                            (resolve) => {
                                releaseState = resolve;
                            }
                        );
                        let stateReleased = false;
                        const releaseHeldState = () => {
                            if (!stateReleased) {
                                stateReleased = true;
                                releaseState();
                            }
                        };
                        const encodedDelCuDocId =
                            encodeURIComponent(delCuDocId);
                        const delCuStateHandler = async (route: any) => {
                            try {
                                const req = route.request();
                                const url = req.url();
                                if (
                                    req.method() === 'GET' &&
                                    (url.includes(delCuGlyphId) ||
                                        url.includes(encodedDelCuDocId) ||
                                        url.includes(delCuDocId))
                                ) {
                                    delCuStateHits += 1;
                                    if (delCuStateHits === 1) {
                                        resolveStateSeen();
                                        await releaseStatePromise;
                                        await route.fulfill({
                                            status: 404,
                                            contentType: 'application/json',
                                            body: JSON.stringify({
                                                error: 'not_found'
                                            })
                                        });
                                        return;
                                    }
                                }
                                await route.fallback();
                            } catch (err) {
                                const msg =
                                    err instanceof Error
                                        ? err.message
                                        : String(err);
                                if (
                                    !/Route is already handled|Target page, context or browser has been closed|Request is already handled/i.test(
                                        msg
                                    )
                                ) {
                                    throw err;
                                }
                            }
                        };
                        await o2Page.route('**/state*', delCuStateHandler);
                        try {
                            const expectedRevision = await mainPage.evaluate(
                                async ({ name, glyphId }) => {
                                    const w = window as any;
                                    const font = w.currentFontModel;
                                    const bridge = w.patchSyncEngine;
                                    bridge.beginTransaction(
                                        `Bump ${name} width for CT-274 catch-up`,
                                        null,
                                        {
                                            compileChangeSource:
                                                'keyboard-sidebearing',
                                            compileEditType: null
                                        }
                                    );
                                    try {
                                        const drawing = font
                                            .findGlyph(name)
                                            ?.findDrawingById?.('M1');
                                        if (drawing) {
                                            drawing.width = 445;
                                        }
                                    } finally {
                                        bridge.endTransaction();
                                    }
                                    await bridge.waitForPendingCloudCommits?.();
                                    return (
                                        bridge?._readGlyphSyncRevision?.(
                                            glyphId
                                        ) ?? null
                                    );
                                },
                                { name: sparseDelCuName, glyphId: delCuGlyphId }
                            );
                            expect(
                                expectedRevision,
                                'FG-2 (CT-274): M bumped scratch glyph revision'
                            ).toBeTruthy();

                            await o2Page.evaluate(
                                ({ glyphId, rev }) => {
                                    const cp = (window as any).cloudPlugin;
                                    const map = rev
                                        ? new Map([[glyphId, rev]])
                                        : undefined;
                                    cp?._enqueueGlyphCatchUp?.(
                                        [glyphId],
                                        { includeUnloaded: true },
                                        map
                                    );
                                },
                                {
                                    glyphId: delCuGlyphId,
                                    rev: expectedRevision
                                }
                            );
                            await withinTime(
                                stateSeenPromise,
                                30000,
                                'FG-2 (CT-274): O2 started GET /state catch-up for unloaded glyph'
                            );

                            await mainPage.evaluate(async (name) => {
                                const w = window as any;
                                const font = w.currentFontModel;
                                font.deleteGlyphs([name]);
                                await w.patchSyncEngine?.waitForPendingCloudCommits?.();
                            }, sparseDelCuName);

                            await expect
                                .poll(
                                    () =>
                                        o2Page.evaluate(
                                            (docId) =>
                                                (
                                                    window as any
                                                ).patchSyncEngine?.isDeletedGlyphDocument?.(
                                                    docId
                                                ) === true,
                                            delCuDocId
                                        ),
                                    {
                                        timeout: 30000,
                                        intervals: [50, 100, 200],
                                        message:
                                            'FG-2 (CT-274): O2 observed remote deletion while catch-up is in flight'
                                    }
                                )
                                .toBe(true);

                            releaseHeldState();

                            await expect
                                .poll(
                                    () =>
                                        o2Page.evaluate((docId) => {
                                            const w = window as any;
                                            const cp = w.cloudPlugin;
                                            const bridge = w.patchSyncEngine;
                                            const state =
                                                cp?._glyphCatchUpStates?.get?.(
                                                    docId
                                                );
                                            return {
                                                settled:
                                                    !state ||
                                                    state.kind === 'idle',
                                                attempts: state?.attempts ?? 0,
                                                inFlight:
                                                    bridge?._glyphCatchUpInFlight?.has?.(
                                                        docId
                                                    ) === true,
                                                guardCount:
                                                    bridge?.glyphCatchUpGuardCount ??
                                                    0
                                            };
                                        }, delCuDocId),
                                    {
                                        timeout: 15000,
                                        intervals: [50, 100, 200],
                                        message:
                                            'FG-2 (CT-274): O2 deleted-unloaded catch-up settled cleanly without retry loop'
                                    }
                                )
                                .toEqual({
                                    settled: true,
                                    attempts: 0,
                                    inFlight: false,
                                    guardCount: 0
                                });
                            expect(
                                delCuStateHits,
                                'FG-2 (CT-274): catchUpCloudDocument exited without retrying deleted unloaded glyph'
                            ).toBe(1);
                            const o2DelCuSessionErrors = await o2Page.evaluate(
                                () =>
                                    (
                                        window as any
                                    ).cloudPlugin?._sessionErrors?.slice?.() ??
                                    []
                            );
                            expect(
                                o2DelCuSessionErrors,
                                'FG-2 (CT-274): zero session errors on O2 after deleted unloaded catch-up'
                            ).toEqual([]);
                        } finally {
                            releaseHeldState();
                            await o2Page
                                .unroute('**/state*', delCuStateHandler)
                                .catch(() => {});
                        }
                    }
                } finally {
                    record('sparse eviction: O2 restores full residency');
                    await o2Page
                        .evaluate(() => {
                            (
                                window as any
                            ).patchSyncEngine?.setSparseResidency?.(false);
                        })
                        .catch(() => {});
                    await mainPage
                        .evaluate(
                            async (names) => {
                                const w = window as any;
                                const font = w.currentFontModel;
                                const toDelete = names.filter((n: string) =>
                                    Boolean(font?.findGlyph?.(n))
                                );
                                if (toDelete.length > 0) {
                                    font.deleteGlyphs(toDelete);
                                    await w.patchSyncEngine?.waitForPendingCloudCommits?.();
                                }
                            },
                            [
                                sparseTombName,
                                sparseRenFrom,
                                sparseRenTo,
                                `${FUZZ_NEW_GLYPH_PREFIX}sparse_del_cu`
                            ]
                        )
                        .catch(() => {});
                    await loadCatalogGlyphs(o2Page);
                    await openFuzzGlyph(o2Page, 'a', FUZZ_STATIONS[0].id);
                }
                snapshot = await checkAll('after O2 sparse re-hydration', {
                    convergeTimeout: 180000
                });
                const rehydratedLiveDocCounts = await o2Page.evaluate(() => {
                    const bridge = (window as any).patchSyncEngine;
                    return {
                        liveDocs:
                            bridge?.listLiveGlyphDocumentIds?.()?.length ?? -1,
                        lruSize: bridge?._liveGlyphLruOrder?.size ?? -1
                    };
                });
                expect(
                    rehydratedLiveDocCounts.liveDocs,
                    'sparse eviction (SY-5): O2 live decoded glyph docs <= MAX_LIVE_GLYPH_DOCS (64) after re-hydration settles'
                ).toBeLessThanOrEqual(64);
                expect(
                    rehydratedLiveDocCounts.lruSize,
                    'sparse eviction (SY-5): O2 _liveGlyphLruOrder <= MAX_LIVE_GLYPH_DOCS (64) after re-hydration settles'
                ).toBeLessThanOrEqual(64);
                if (typeof qWidthBeforeSparse === 'number') {
                    expect(
                        (snapshot.glyphs['q'] as any)?.M1?.width,
                        'sparse eviction: q/M1 restored width converged across all 5 windows'
                    ).toBe(qWidthBeforeSparse);
                }
                step++;
            }

            // ── Phase 3f-linked (FG-2, Cycle 71): linked-window sparse eviction + remote edit + BroadcastChannel hydration + 503 retry + edit/undo/redo ─
            {
                const iPage = windows[3].page;
                const l2Page = windows[4].page;
                const behArWidthBeforeLinkedSparse = (
                    snapshot.glyphs['beh-ar'] as any
                )?.M1?.width as number | undefined;
                record(
                    'linked sparse eviction (FG-2): evict beh-ar on I + L2, remote edit +5 on M, hydrate via L2 with /pack 503 retry, edit +3 + undo + redo on L2'
                );
                await openFuzzGlyph(iPage, 'a', FUZZ_STATIONS[0].id);
                await openFuzzGlyph(l2Page, 'a', FUZZ_STATIONS[0].id);
                await Promise.all(
                    [iPage, l2Page].map((page) =>
                        page.evaluate(async () => {
                            const editor = (window as any).glyphCanvas
                                ?.textRunEditor;
                            if (editor) {
                                editor.setTextBuffer?.('lnm');
                                await editor.shapeText?.(true);
                                await editor.selectGlyphByIndex?.(0, true);
                            }
                        })
                    )
                );
                await expect
                    .poll(
                        () =>
                            iPage.evaluate(() => {
                                const cp = (window as any).cloudPlugin;
                                return {
                                    residentClosure:
                                        cp?._residentClosureState?.kind ??
                                        'idle',
                                    overviewHydration:
                                        cp?._overviewHydrationState?.kind ??
                                        'idle'
                                };
                            }),
                        {
                            timeout: 10000,
                            intervals: [50, 100, 200],
                            message:
                                'linked sparse eviction (FG-2): I resident-closure and overview-hydration idle before eviction'
                        }
                    )
                    .toEqual({
                        residentClosure: 'idle',
                        overviewHydration: 'idle'
                    });
                let linkedPack503Left = 1;
                const isBenignLinkedPackRouteError = (err: unknown) => {
                    const msg =
                        err instanceof Error ? err.message : String(err);
                    return /Route is already handled|Target page, context or browser has been closed|Request is already handled/i.test(
                        msg
                    );
                };
                const linkedPack503Handler = async (route: any) => {
                    try {
                        if (
                            route.request().method() === 'POST' &&
                            linkedPack503Left > 0
                        ) {
                            linkedPack503Left -= 1;
                            await route.fulfill({
                                status: 503,
                                contentType: 'application/json',
                                body: JSON.stringify({
                                    code: 'state_unavailable',
                                    retryable: true,
                                    error: 'fuzz transient 503 on linked sparse pack hydrate'
                                })
                            });
                            return;
                        }
                        await route.fallback();
                    } catch (err) {
                        if (!isBenignLinkedPackRouteError(err)) {
                            throw err;
                        }
                    }
                };
                try {
                    const evicted = await iPage.evaluate(() => {
                        const w = window as any;
                        const bridge = w.patchSyncEngine;
                        const keepNames = ['.notdef', 'l', 'n', 'm', 'a'];
                        const keepIds = keepNames
                            .map((name) =>
                                bridge
                                    ?.glyphDocumentIdForName?.(name)
                                    ?.replace(/^glyph:/, '')
                            )
                            .filter(Boolean);
                        const behArDocId =
                            bridge?.glyphDocumentIdForName?.('beh-ar') ?? null;
                        bridge?.beginSparseWorkingSet?.(keepIds);
                        bridge?.unloadCleanGlyphDocuments?.(keepIds, {
                            ignorePeers: true
                        });
                        const liveIds: string[] =
                            bridge?.listLiveGlyphDocumentIds?.() ?? [];
                        w.windowSync?.broadcastSparseResidency?.({
                            sparse: bridge?.hasSparseWorkingSet?.() === true,
                            workingGlyphIds:
                                bridge?.listSparseWorkingGlyphIds?.() ?? [],
                            residentGlyphIds: liveIds.map((docId: string) =>
                                docId.startsWith('glyph:')
                                    ? docId.slice('glyph:'.length)
                                    : docId
                            ),
                            previewOnly: false
                        });
                        return {
                            behArDocId,
                            iResident: behArDocId
                                ? bridge?.hasResidentGlyphDocument?.(
                                      behArDocId
                                  ) === true
                                : null
                        };
                    });
                    expect(
                        evicted.behArDocId,
                        'linked sparse eviction (FG-2): resolved beh-ar document id on I'
                    ).toBeTruthy();
                    expect(
                        evicted.iResident,
                        'linked sparse eviction (FG-2): beh-ar evicted on main window I'
                    ).toBe(false);
                    await expect
                        .poll(
                            () =>
                                l2Page.evaluate(
                                    (docId) =>
                                        (
                                            window as any
                                        ).patchSyncEngine?.hasResidentGlyphDocument?.(
                                            docId
                                        ) === true,
                                    evicted.behArDocId as string
                                ),
                            {
                                timeout: 15000,
                                intervals: [50, 100, 200],
                                message:
                                    'linked sparse eviction (FG-2): sparse-residency relay evicted beh-ar on linked window L2'
                            }
                        )
                        .toBe(false);
                    await applyFuzzEdit(mainPage, {
                        kind: 'width',
                        glyph: 'beh-ar',
                        master: 'M1',
                        dw: 5
                    });
                    await waitForCloudLiveIdle(mainPage, 60000);
                    await iPage.route('**/room/*/pack*', linkedPack503Handler);
                    await l2Page.evaluate(async () => {
                        const w = window as any;
                        await w.windowSync?.requestHydration?.({
                            glyphNames: ['beh-ar'],
                            purpose: 'ui'
                        });
                    });
                    expect(
                        linkedPack503Left,
                        'linked sparse eviction (FG-2): injected transient 503 on I /pack actually fired and recovered'
                    ).toBe(0);
                    await expect
                        .poll(
                            async () => {
                                const [iState, l2State] = await Promise.all([
                                    iPage.evaluate((docId) => {
                                        const w = window as any;
                                        return {
                                            resident:
                                                w.patchSyncEngine?.hasResidentGlyphDocument?.(
                                                    docId
                                                ) === true,
                                            width:
                                                w.currentFontModel
                                                    ?.findGlyph?.('beh-ar')
                                                    ?.findDrawingById?.('M1')
                                                    ?.width ?? null
                                        };
                                    }, evicted.behArDocId as string),
                                    l2Page.evaluate((docId) => {
                                        const w = window as any;
                                        return {
                                            resident:
                                                w.patchSyncEngine?.hasResidentGlyphDocument?.(
                                                    docId
                                                ) === true,
                                            width:
                                                w.currentFontModel
                                                    ?.findGlyph?.('beh-ar')
                                                    ?.findDrawingById?.('M1')
                                                    ?.width ?? null
                                        };
                                    }, evicted.behArDocId as string)
                                ]);
                                return { iState, l2State };
                            },
                            {
                                timeout: 30000,
                                intervals: [50, 100, 200],
                                message:
                                    'linked sparse eviction (FG-2): beh-ar re-hydrated with M +5 width on both I and L2'
                            }
                        )
                        .toEqual({
                            iState: {
                                resident: true,
                                width:
                                    typeof behArWidthBeforeLinkedSparse ===
                                    'number'
                                        ? behArWidthBeforeLinkedSparse + 5
                                        : expect.any(Number)
                            },
                            l2State: {
                                resident: true,
                                width:
                                    typeof behArWidthBeforeLinkedSparse ===
                                    'number'
                                        ? behArWidthBeforeLinkedSparse + 5
                                        : expect.any(Number)
                            }
                        });
                    await openFuzzGlyph(l2Page, 'beh-ar', FUZZ_STATIONS[0].id);
                    await applyFuzzEdit(l2Page, {
                        kind: 'width',
                        glyph: 'beh-ar',
                        master: 'M1',
                        dw: 3
                    });
                    await waitForCloudLiveIdle(iPage, 60000);
                    await expect
                        .poll(
                            () =>
                                mainPage.evaluate(
                                    () =>
                                        (window as any).currentFontModel
                                            ?.findGlyph?.('beh-ar')
                                            ?.findDrawingById?.('M1')?.width ??
                                        null
                                ),
                            {
                                timeout: 30000,
                                intervals: [50, 100, 200],
                                message:
                                    'linked sparse eviction (FG-2): L2 +3 edit on re-hydrated beh-ar propagated to M'
                            }
                        )
                        .toBe(
                            typeof behArWidthBeforeLinkedSparse === 'number'
                                ? behArWidthBeforeLinkedSparse + 8
                                : expect.any(Number)
                        );
                    await applyFuzzEdit(l2Page, {
                        kind: 'undo',
                        glyph: 'beh-ar',
                        master: 'M1'
                    });
                    await waitForCloudLiveIdle(iPage, 60000);
                    if (typeof behArWidthBeforeLinkedSparse === 'number') {
                        await expect
                            .poll(
                                () =>
                                    mainPage.evaluate(
                                        () =>
                                            (window as any).currentFontModel
                                                ?.findGlyph?.('beh-ar')
                                                ?.findDrawingById?.('M1')
                                                ?.width ?? null
                                    ),
                                {
                                    timeout: 30000,
                                    intervals: [50, 100, 200],
                                    message:
                                        'linked sparse eviction (FG-2): L2 undo reverted beh-ar width to +5 on M'
                                }
                            )
                            .toBe(behArWidthBeforeLinkedSparse + 5);
                    }
                    await applyFuzzEdit(l2Page, {
                        kind: 'redo',
                        glyph: 'beh-ar',
                        master: 'M1'
                    });
                    await waitForCloudLiveIdle(iPage, 60000);
                } finally {
                    await iPage
                        .unroute('**/room/*/pack*', linkedPack503Handler)
                        .catch(() => {});
                    await iPage
                        .evaluate(() => {
                            (
                                window as any
                            ).patchSyncEngine?.setSparseResidency?.(false);
                        })
                        .catch(() => {});
                    await l2Page
                        .evaluate(() => {
                            (
                                window as any
                            ).patchSyncEngine?.setSparseResidency?.(false);
                        })
                        .catch(() => {});
                    await loadCatalogGlyphs(iPage);
                    await iPage
                        .evaluate(() => {
                            const w = window as any;
                            const bridge = w.patchSyncEngine;
                            const liveIds: string[] =
                                bridge?.listLiveGlyphDocumentIds?.() ?? [];
                            w.windowSync?.broadcastSparseResidency?.({
                                sparse: false,
                                workingGlyphIds: [],
                                residentGlyphIds: liveIds.map(
                                    (docId: string) =>
                                        docId.startsWith('glyph:')
                                            ? docId.slice('glyph:'.length)
                                            : docId
                                ),
                                previewOnly: false
                            });
                        })
                        .catch(() => {});
                    await openFuzzGlyph(iPage, 'a', FUZZ_STATIONS[0].id);
                    await openFuzzGlyph(l2Page, 'a', FUZZ_STATIONS[0].id);
                }
                snapshot = await checkAll(
                    'after FG-2 linked sparse eviction & hydration',
                    { convergeTimeout: 180000 }
                );
                if (typeof behArWidthBeforeLinkedSparse === 'number') {
                    expect(
                        (snapshot.glyphs['beh-ar'] as any)?.M1?.width,
                        'linked sparse eviction (FG-2): final beh-ar/M1 width (+5 from M, +3 redone from L2) converged across all 5 windows'
                    ).toBe(behArWidthBeforeLinkedSparse + 8);
                }
                step++;
            }

            // ── Phase 3g-wal (FG-5): WAL IDB QuotaExceededError → in-memory send → recover() ─
            {
                const o2Page = windows[2].page;
                record(
                    'WAL IDB fault (FG-5): O2 simulates QuotaExceededError, commits edit, converges, and recovers WAL'
                );
                await openFuzzGlyph(o2Page, 'a', FUZZ_STATIONS[0].id);
                let walPatched = false;
                let tookOffline = false;
                try {
                    walPatched = await o2Page.evaluate(() => {
                        const wal = (window as any).cloudPlugin?._liveSession
                            ?._wal;
                        if (!wal || typeof wal._putRows !== 'function') {
                            return false;
                        }
                        const origPutRows = wal._putRows.bind(wal);
                        (window as any).__fuzzOrigWalPutRows = origPutRows;
                        const probe = {
                            sawUnavailable: false,
                            maxUnpersisted: 0,
                            quotaErrors: 0
                        };
                        (window as any).__fuzzWalFaultProbe = probe;
                        (window as any).__fuzzWalFaultUnsub =
                            typeof wal.onChange === 'function'
                                ? wal.onChange(() => {
                                      if (wal.health === 'unavailable') {
                                          probe.sawUnavailable = true;
                                      }
                                      const unpersisted =
                                          wal._unpersisted?.size ?? 0;
                                      if (unpersisted > probe.maxUnpersisted) {
                                          probe.maxUnpersisted = unpersisted;
                                      }
                                  })
                                : null;
                        wal._putRows = async () => {
                            probe.quotaErrors += 1;
                            const err = new Error(
                                'fuzz simulated QuotaExceededError'
                            );
                            err.name = 'QuotaExceededError';
                            throw err;
                        };
                        return true;
                    });
                    expect(
                        walPatched,
                        'WAL IDB fault (FG-5): patched O2 WAL _putRows'
                    ).toBe(true);
                    await ownerSecondContext.setOffline(true);
                    tookOffline = true;
                    await applyFuzzEdit(
                        o2Page,
                        { kind: 'width', glyph: 'a', master: 'M1', dw: 4 },
                        { skipOpen: true, awaitCloud: false }
                    );
                    await expect
                        .poll(
                            () =>
                                o2Page.evaluate(() => {
                                    const wal = (window as any).cloudPlugin
                                        ?._liveSession?._wal;
                                    const probe = (window as any)
                                        .__fuzzWalFaultProbe;
                                    return {
                                        health: wal?.health ?? null,
                                        unpersisted:
                                            wal?._unpersisted?.size ?? 0,
                                        sawUnavailable: Boolean(
                                            probe?.sawUnavailable
                                        ),
                                        maxUnpersisted:
                                            probe?.maxUnpersisted ?? 0,
                                        quotaErrors: probe?.quotaErrors ?? 0
                                    };
                                }),
                            {
                                timeout: 10000,
                                intervals: [25, 50, 100],
                                message:
                                    'WAL IDB fault (FG-5): O2 WAL entered unavailable with unpersisted in-memory row on QuotaExceededError'
                            }
                        )
                        .toMatchObject({
                            health: 'unavailable',
                            sawUnavailable: true
                        });
                    const faultState = await o2Page.evaluate(() => {
                        const wal = (window as any).cloudPlugin?._liveSession
                            ?._wal;
                        const probe = (window as any).__fuzzWalFaultProbe;
                        return {
                            unpersisted: wal?._unpersisted?.size ?? 0,
                            maxUnpersisted: probe?.maxUnpersisted ?? 0,
                            quotaErrors: probe?.quotaErrors ?? 0
                        };
                    });
                    expect(
                        faultState.unpersisted,
                        'WAL IDB fault (FG-5): O2 WAL holds unpersisted row in memory while offline'
                    ).toBeGreaterThan(0);
                    expect(
                        faultState.quotaErrors,
                        'WAL IDB fault (FG-5): simulated QuotaExceededError fired'
                    ).toBeGreaterThan(0);
                    // Bring O2 back online while IDB is STILL throwing
                    // QuotaExceededError to prove in-memory WAL rows still
                    // flush and reach the room without IndexedDB persistence.
                    await ownerSecondContext.setOffline(false);
                    tookOffline = false;
                    await waitForCloudLiveIdle(o2Page, 60000);
                    // FG-4 / FG-1: ACKing the unpersisted in-memory row while
                    // `_putRows` is still throwing QuotaExceededError must NOT
                    // prematurely flip WAL health back to 'ready' before
                    // `recover()` probes IndexedDB.
                    const walAfterAckWhileBroken = await o2Page.evaluate(() => {
                        const wal = (window as any).cloudPlugin?._liveSession
                            ?._wal;
                        return {
                            health: wal?.health ?? null,
                            unpersisted: wal?._unpersisted?.size ?? -1
                        };
                    });
                    expect(
                        walAfterAckWhileBroken,
                        'WAL IDB fault (FG-4/FG-1): WAL stays unavailable after ACK while IDB still throws'
                    ).toEqual({
                        health: 'unavailable',
                        unpersisted: 0
                    });
                } finally {
                    if (tookOffline) {
                        await ownerSecondContext
                            .setOffline(false)
                            .catch(() => {});
                    }
                    await o2Page
                        .evaluate(async () => {
                            const wal = (window as any).cloudPlugin
                                ?._liveSession?._wal;
                            const unsub = (window as any).__fuzzWalFaultUnsub;
                            if (typeof unsub === 'function') {
                                unsub();
                            }
                            delete (window as any).__fuzzWalFaultUnsub;
                            delete (window as any).__fuzzWalFaultProbe;
                            const orig = (window as any).__fuzzOrigWalPutRows;
                            if (wal && typeof orig === 'function') {
                                wal._putRows = orig;
                            }
                            delete (window as any).__fuzzOrigWalPutRows;
                            if (wal && typeof wal.recover === 'function') {
                                await wal.recover().catch(() => false);
                            }
                        })
                        .catch(() => {});
                }
                const walRecovered = await o2Page.evaluate(() => {
                    const wal = (window as any).cloudPlugin?._liveSession?._wal;
                    const fm = (window as any).fontManager;
                    return {
                        health: wal?.health ?? null,
                        unpersisted: wal?._unpersisted?.size ?? -1,
                        pendingDeletes: wal?._pendingDeletes?.size ?? -1,
                        persistFailureKind: fm
                            ? fm.hasCloudPersistFailure
                                ? 'failed'
                                : 'ok'
                            : null
                    };
                });
                expect(
                    walRecovered,
                    'WAL IDB fault (FG-5/FG-2): O2 WAL recovered cleanly to ready with zero unpersisted/pendingDeletes and ok persistFailureState'
                ).toEqual({
                    health: 'ready',
                    unpersisted: 0,
                    pendingDeletes: 0,
                    persistFailureKind: 'ok'
                });
                // FG-4: also exercise IDB delete failure during `acknowledge()`
                // (`_pendingDeletes -> unavailable -> recover() -> ready`) and
                // verify `fontManager.cloudPersistFailureState` stays `'ok'`.
                record(
                    'WAL IDB delete fault (FG-4): O2 fails IDBObjectStore.delete during acknowledge() → _pendingDeletes → recover()'
                );
                let deleteFaultPatched = false;
                try {
                    deleteFaultPatched = await o2Page.evaluate(() => {
                        const wal = (window as any).cloudPlugin?._liveSession
                            ?._wal;
                        if (
                            !wal ||
                            typeof IDBObjectStore === 'undefined' ||
                            typeof IDBObjectStore.prototype.delete !==
                                'function'
                        ) {
                            return false;
                        }
                        const origDelete = IDBObjectStore.prototype.delete;
                        (window as any).__fuzzOrigIdbDelete = origDelete;
                        const probe = {
                            remainingFailures: 2,
                            deleteErrors: 0,
                            sawPendingDelete: false,
                            sawUnavailable: false
                        };
                        (window as any).__fuzzWalDeleteProbe = probe;
                        (window as any).__fuzzWalDeleteUnsub =
                            typeof wal.onChange === 'function'
                                ? wal.onChange(() => {
                                      if (wal.health === 'unavailable') {
                                          probe.sawUnavailable = true;
                                      }
                                      if (
                                          (wal._pendingDeletes?.size ?? 0) > 0
                                      ) {
                                          probe.sawPendingDelete = true;
                                      }
                                  })
                                : null;
                        IDBObjectStore.prototype.delete = function (
                            this: IDBObjectStore,
                            ...args: [IDBValidKey | IDBKeyRange]
                        ) {
                            if (
                                this.name === 'pending-transactions' &&
                                probe.remainingFailures > 0
                            ) {
                                probe.remainingFailures -= 1;
                                probe.deleteErrors += 1;
                                const err = new Error(
                                    'fuzz simulated IDB delete failure'
                                );
                                err.name = 'InvalidStateError';
                                throw err;
                            }
                            return origDelete.apply(this, args);
                        };
                        return true;
                    });
                    expect(
                        deleteFaultPatched,
                        'WAL IDB delete fault (FG-4): patched IDBObjectStore.prototype.delete on O2'
                    ).toBe(true);
                    await applyFuzzEdit(
                        o2Page,
                        { kind: 'width', glyph: 'a', master: 'M1', dw: -2 },
                        { skipOpen: true, awaitCloud: true }
                    );
                    await expect
                        .poll(
                            () =>
                                o2Page.evaluate(() => {
                                    const wal = (window as any).cloudPlugin
                                        ?._liveSession?._wal;
                                    const probe = (window as any)
                                        .__fuzzWalDeleteProbe;
                                    return {
                                        deleteErrors: probe?.deleteErrors ?? 0,
                                        sawPendingDelete:
                                            Boolean(probe?.sawPendingDelete) ||
                                            (wal?._pendingDeletes?.size ?? 0) >
                                                0,
                                        sawUnavailable:
                                            Boolean(probe?.sawUnavailable) ||
                                            wal?.health === 'unavailable'
                                    };
                                }),
                            {
                                timeout: 15000,
                                intervals: [25, 50, 100],
                                message:
                                    'WAL IDB delete fault (FG-4): O2 recorded _pendingDeletes and entered unavailable on IDB delete failure'
                            }
                        )
                        .toEqual({
                            deleteErrors: 2,
                            sawPendingDelete: true,
                            sawUnavailable: true
                        });
                } finally {
                    await o2Page
                        .evaluate(async () => {
                            const origDelete = (window as any)
                                .__fuzzOrigIdbDelete;
                            if (typeof origDelete === 'function') {
                                IDBObjectStore.prototype.delete = origDelete;
                            }
                            delete (window as any).__fuzzOrigIdbDelete;
                            const unsub = (window as any).__fuzzWalDeleteUnsub;
                            if (typeof unsub === 'function') {
                                unsub();
                            }
                            delete (window as any).__fuzzWalDeleteUnsub;
                            delete (window as any).__fuzzWalDeleteProbe;
                            const wal = (window as any).cloudPlugin
                                ?._liveSession?._wal;
                            if (wal && typeof wal.recover === 'function') {
                                await wal.recover().catch(() => false);
                            }
                        })
                        .catch(() => {});
                }
                const walAfterDeleteRecover = await o2Page.evaluate(() => {
                    const wal = (window as any).cloudPlugin?._liveSession?._wal;
                    const fm = (window as any).fontManager;
                    return {
                        health: wal?.health ?? null,
                        unpersisted: wal?._unpersisted?.size ?? -1,
                        pendingDeletes: wal?._pendingDeletes?.size ?? -1,
                        persistFailureKind: fm
                            ? fm.hasCloudPersistFailure
                                ? 'failed'
                                : 'ok'
                            : null
                    };
                });
                expect(
                    walAfterDeleteRecover,
                    'WAL IDB delete fault (FG-4/FG-2): O2 WAL recovered _pendingDeletes cleanly to ready with ok persistFailureState'
                ).toEqual({
                    health: 'ready',
                    unpersisted: 0,
                    pendingDeletes: 0,
                    persistFailureKind: 'ok'
                });
                snapshot = await checkAll('after WAL IDB fault recovery', {
                    convergeTimeout: 120000
                });
                step++;
            }

            // ── Phase 3g-signin (FG-5): sign-out → sign-in recovery with queued HTTP edit ─
            {
                const o2Page = windows[2].page;
                record(
                    'sign-out recovery (FG-5): O2 hits 401 on HTTP publish + room-token → signed-out → resumeAfterSignIn()'
                );
                await openFuzzGlyph(o2Page, 'a', FUZZ_STATIONS[0].id);
                // FG-5 (verifying FG-2): seed a held peer leading part on O2's
                // live `glyph:a` WS adapter and an in-flight revision-feed flag
                // on `font-core` before triggering 401 sign-out so we prove
                // `_stopForAccessLoss` runs `_abandonSocketState()`, clears
                // `_partedInbound`, steps `_appliedLogId` back, and resets
                // `_initialSyncState` + `glyphRevisionFeedState` before
                // `resumeAfterSignIn()`.
                const seededSignOutWsState = await o2Page.evaluate(async () => {
                    const w = window as any;
                    const session = w.cloudPlugin?._liveSession;
                    const bridge = w.patchSyncEngine;
                    await session?.settleLiveDocuments?.();
                    const aDocId = bridge?.glyphDocumentIdForName?.('a');
                    const getAdapter = (docId: string | null | undefined) => {
                        if (!docId) return null;
                        const st = session?.getGlyphTransportState?.(docId);
                        return st &&
                            (st.kind === 'socket' ||
                                st.kind === 'draining' ||
                                st.kind === 'connecting')
                            ? st.adapter
                            : null;
                    };
                    const aAdapter = getAdapter(aDocId);
                    const coreAdapter = getAdapter('font-core');
                    if (
                        !aAdapter?._partedInbound ||
                        typeof aAdapter._appliedLogId !== 'number' ||
                        !coreAdapter?._glyphRevisionFeedState
                    ) {
                        return { seeded: false as const };
                    }
                    const appliedBefore: number = aAdapter._appliedLogId;
                    const syntheticLogId = appliedBefore + 1;
                    aAdapter._partedInbound.accept(
                        new Uint8Array([0, 0]),
                        [
                            {
                                transactionId: 'fuzz-signout-part#part-1/2',
                                clientId: 'fuzz-peer',
                                windowId: 'fuzz-peer',
                                timestamp: Date.now(),
                                changes: [],
                                part: {
                                    of: 'fuzz-signout-part',
                                    index: 0,
                                    total: 2
                                }
                            }
                        ],
                        Date.now(),
                        syntheticLogId
                    );
                    aAdapter._appliedLogId = syntheticLogId;
                    coreAdapter._glyphRevisionFeedState.requestInFlight = true;
                    return {
                        seeded: true as const,
                        aDocId: aDocId as string,
                        appliedBefore
                    };
                });
                let live401Left = 1;
                let token401Left = 1;
                let enteredSignedOut = false;
                const isBenignSignInRouteError = (err: unknown) => {
                    const msg =
                        err instanceof Error ? err.message : String(err);
                    return /Route is already handled|Target page, context or browser has been closed|Request is already handled/i.test(
                        msg
                    );
                };
                const o2Live401Handler = async (route: any) => {
                    try {
                        if (
                            route.request().method() === 'POST' &&
                            live401Left > 0
                        ) {
                            live401Left -= 1;
                            await route.fulfill({
                                status: 401,
                                contentType: 'application/json',
                                body: JSON.stringify({
                                    error: 'fuzz simulated 401 on HTTP /live'
                                })
                            });
                            return;
                        }
                        await route.fallback();
                    } catch (err) {
                        if (!isBenignSignInRouteError(err)) {
                            throw err;
                        }
                    }
                };
                const o2Token401Handler = async (route: any) => {
                    try {
                        if (token401Left > 0) {
                            token401Left -= 1;
                            await route.fulfill({
                                status: 401,
                                contentType: 'application/json',
                                body: JSON.stringify({
                                    error: 'fuzz simulated signed-out 401 on room-token'
                                })
                            });
                            return;
                        }
                        await route.fallback();
                    } catch (err) {
                        if (!isBenignSignInRouteError(err)) {
                            throw err;
                        }
                    }
                };
                await o2Page.route('**/live*', o2Live401Handler);
                await o2Page.route('**/room-token*', o2Token401Handler);
                try {
                    const committed = await o2Page.evaluate(() => {
                        const w = window as any;
                        const bridge = w.patchSyncEngine;
                        const drawing = w.currentFontModel
                            ?.findGlyph?.('beh-ar')
                            ?.findDrawingById?.('M1');
                        if (!bridge || !drawing) {
                            return false;
                        }
                        bridge.beginTransaction(
                            'Fuzz sign-out queued HTTP edit',
                            null,
                            {
                                compileChangeSource: 'keyboard-sidebearing',
                                compileEditType: null
                            }
                        );
                        try {
                            drawing.width = (drawing.width ?? 500) + 3;
                        } finally {
                            bridge.endTransaction();
                        }
                        return true;
                    });
                    expect(
                        committed,
                        'sign-out recovery (FG-5): committed non-active beh-ar width edit on O2'
                    ).toBe(true);
                    await expect
                        .poll(
                            () =>
                                o2Page.evaluate(
                                    () =>
                                        (window as any).cloudPlugin
                                            ?._liveSession
                                            ?.sessionLifecycleState?.kind ??
                                        null
                                ),
                            {
                                timeout: 15000,
                                intervals: [50, 100, 250],
                                message:
                                    'sign-out recovery (FG-5): O2 entered signed-out on 401 room-token'
                            }
                        )
                        .toBe('signed-out');
                    enteredSignedOut = true;
                    if (seededSignOutWsState.seeded) {
                        const postSignOutWsState = await o2Page.evaluate(
                            (docId) => {
                                const w = window as any;
                                const session = w.cloudPlugin?._liveSession;
                                const getAdapter = (id: string) => {
                                    const st =
                                        session?.getGlyphTransportState?.(id);
                                    return st &&
                                        (st.kind === 'socket' ||
                                            st.kind === 'draining' ||
                                            st.kind === 'connecting')
                                        ? st.adapter
                                        : null;
                                };
                                const aAdapter = getAdapter(docId);
                                const coreAdapter = getAdapter('font-core');
                                return {
                                    partedSize:
                                        aAdapter?._partedInbound?.size ?? -1,
                                    partedHeldFromLogId:
                                        aAdapter?._partedInbound?.earliestHeldLogId?.() ??
                                        null,
                                    appliedLogId: aAdapter?._appliedLogId ?? -1,
                                    initialSyncKind:
                                        aAdapter?.initialSyncState?.kind ??
                                        null,
                                    revFeedInFlight:
                                        coreAdapter?._glyphRevisionFeedState
                                            ?.requestInFlight ?? null,
                                    broken: (
                                        w.__collabBrokenDocuments?.() ?? []
                                    ).map((d: any) => String(d.documentId))
                                };
                            },
                            seededSignOutWsState.aDocId
                        );
                        expect(
                            postSignOutWsState.partedSize,
                            'sign-out recovery (FG-5/FG-2): _stopForAccessLoss cleared _partedInbound'
                        ).toBe(0);
                        expect(
                            postSignOutWsState.partedHeldFromLogId,
                            'sign-out recovery (FG-5/FG-2): _stopForAccessLoss cleared _partedInbound.earliestHeldLogId()'
                        ).toBeNull();
                        expect(
                            postSignOutWsState.appliedLogId,
                            'sign-out recovery (FG-5/FG-2): _stopForAccessLoss stepped _appliedLogId back before held leading part'
                        ).toBeLessThanOrEqual(
                            seededSignOutWsState.appliedBefore
                        );
                        expect(
                            postSignOutWsState.initialSyncKind,
                            'sign-out recovery (FG-5/FG-2): _stopForAccessLoss reset initialSyncState to idle'
                        ).toBe('idle');
                        expect(
                            postSignOutWsState.revFeedInFlight,
                            'sign-out recovery (FG-5/FG-2): _stopForAccessLoss cleared font-core glyphRevisionFeed.requestInFlight'
                        ).toBe(false);
                        expect(
                            postSignOutWsState.broken,
                            'sign-out recovery (FG-5/FG-2): zero broken documents after live-WS/parted sign-out'
                        ).toEqual([]);
                    }
                } finally {
                    await o2Page
                        .unroute('**/live*', o2Live401Handler)
                        .catch(() => {});
                    await o2Page
                        .unroute('**/room-token*', o2Token401Handler)
                        .catch(() => {});
                    if (seededSignOutWsState.seeded && !enteredSignedOut) {
                        await o2Page
                            .evaluate(
                                ({ docId, appliedBefore }) => {
                                    const w = window as any;
                                    const session = w.cloudPlugin?._liveSession;
                                    const getAdapter = (id: string) => {
                                        const st =
                                            session?.getGlyphTransportState?.(
                                                id
                                            );
                                        return st &&
                                            (st.kind === 'socket' ||
                                                st.kind === 'draining' ||
                                                st.kind === 'connecting')
                                            ? st.adapter
                                            : null;
                                    };
                                    const aAdapter = getAdapter(docId);
                                    const coreAdapter = getAdapter('font-core');
                                    aAdapter?._partedInbound?.clear?.();
                                    if (aAdapter) {
                                        aAdapter._appliedLogId = appliedBefore;
                                    }
                                    if (coreAdapter?._glyphRevisionFeedState) {
                                        coreAdapter._glyphRevisionFeedState.requestInFlight = false;
                                    }
                                },
                                {
                                    docId: seededSignOutWsState.aDocId,
                                    appliedBefore:
                                        seededSignOutWsState.appliedBefore
                                }
                            )
                            .catch(() => {});
                    }
                }
                expect(
                    live401Left === 0 && token401Left === 0,
                    'sign-out recovery (FG-5): both 401 faults fired'
                ).toBe(true);
                // FG-4 / FG-1: while O2 is signed-out, (a) M applies a
                // `font-core` kerning edit + an edit on O2's open live-WS glyph
                // `a` (M2), and (b) O2 refuses new local edits (`read-only`)
                // until `resumeAfterSignIn()` restores write access, after
                // which O2 commits a live-WS `glyph:a` (M1) edit and all edits
                // converge cleanly.
                const signOutKernStation = FUZZ_STATIONS[0].id;
                const signOutKernPair = pick(FUZZ_KERN_PAIRS);
                const signOutKernValue =
                    (snapshot.kerning[signOutKernStation]?.[signOutKernPair] ??
                        0) === 42
                        ? -42
                        : 42;
                const aM1WidthBeforeSignOut = Number(
                    (snapshot.glyphs['a'] as any)?.M1?.width ?? 0
                );
                const aM2WidthBeforeSignOut = Number(
                    (snapshot.glyphs['a'] as any)?.M2?.width ?? 0
                );
                record(
                    `sign-out recovery (FG-4/FG-1): while O2 is signed-out, M sets ${signOutKernPair}/${signOutKernStation}=${signOutKernValue} + a/M2 +6, and O2 refuses local edits until sign-in`
                );
                await applyFuzzEdit(mainPage, {
                    kind: 'kern',
                    master: signOutKernStation,
                    pair: signOutKernPair,
                    value: signOutKernValue
                });
                await applyFuzzEdit(mainPage, {
                    kind: 'width',
                    glyph: 'a',
                    master: 'M2',
                    dw: 6
                });
                await expect(
                    applyFuzzEdit(
                        o2Page,
                        { kind: 'width', glyph: 'a', master: 'M1', dw: 5 },
                        { skipOpen: true, awaitCloud: false }
                    ),
                    'sign-out recovery (FG-4): O2 refuses local edits while signed-out'
                ).rejects.toThrow(/read-only/i);
                // FG-4: inject a 1-shot 503 on `/room-token` when invoking
                // `resumeAfterSignIn()` to verify O2 stays `signed-out` (does
                // not assume `writable` with the stale pre-signout token) and
                // recovers automatically via its bounded retry timer.
                let resumeToken503Left = 1;
                const o2ResumeToken503Handler = async (route: any) => {
                    try {
                        if (
                            route.request().method() !== 'OPTIONS' &&
                            resumeToken503Left > 0
                        ) {
                            resumeToken503Left -= 1;
                            await route.fulfill({
                                status: 503,
                                contentType: 'application/json',
                                body: JSON.stringify({
                                    error: 'fuzz simulated transient 503 on resumeAfterSignIn room-token'
                                })
                            });
                            return;
                        }
                        await route.fallback();
                    } catch (err) {
                        if (!isBenignSignInRouteError(err)) {
                            throw err;
                        }
                    }
                };
                await o2Page.route(
                    '**/api/cloud/assets/*/room-token*',
                    o2ResumeToken503Handler
                );
                try {
                    const resumeSnapshot = await o2Page.evaluate(async () => {
                        const session = (window as any).cloudPlugin
                            ?._liveSession;
                        await session?.resumeAfterSignIn?.();
                        const lc = session?.sessionLifecycleState;
                        return {
                            lifecycleKind: lc?.kind ?? null,
                            retryArmed:
                                lc?.kind === 'signed-out' &&
                                lc.retryTimer != null
                        };
                    });
                    expect(
                        resumeToken503Left,
                        'sign-out recovery (FG-4): transient 503 on resumeAfterSignIn room-token fired'
                    ).toBe(0);
                    expect(
                        resumeSnapshot.lifecycleKind,
                        'sign-out recovery (FG-4): O2 stayed signed-out after transient 503 on resumeAfterSignIn'
                    ).toBe('signed-out');
                } finally {
                    await o2Page
                        .unroute(
                            '**/api/cloud/assets/*/room-token*',
                            o2ResumeToken503Handler
                        )
                        .catch(() => {});
                }
                await waitForCloudLiveIdle(o2Page, 60000);
                await applyFuzzEdit(
                    o2Page,
                    { kind: 'width', glyph: 'a', master: 'M1', dw: 5 },
                    { skipOpen: true }
                );
                snapshot = await checkAll('after sign-out/sign-in recovery', {
                    convergeTimeout: 120000
                });
                expect(
                    snapshot.kerning[signOutKernStation]?.[signOutKernPair],
                    'sign-out recovery (FG-4/FG-1): M font-core kerning edit during O2 sign-out survived and converged'
                ).toBe(signOutKernValue);
                expect(
                    (snapshot.glyphs['a'] as any)?.M2?.width,
                    'sign-out recovery (FG-4/FG-1): M glyph:a/M2 edit during O2 sign-out survived and converged'
                ).toBe(aM2WidthBeforeSignOut + 6);
                expect(
                    (snapshot.glyphs['a'] as any)?.M1?.width,
                    'sign-out recovery (FG-4/FG-1): O2 live-WS glyph:a/M1 edit after sign-in flushed and converged'
                ).toBe(aM1WidthBeforeSignOut + 5);
                const o2PendingAfterSignIn = await o2Page.evaluate(
                    () =>
                        (window as any).cloudPlugin?._liveSession
                            ?.pendingSyncCount ?? -1
                );
                expect(
                    o2PendingAfterSignIn,
                    'sign-out recovery (FG-4/FG-1): O2 WAL backlog drained to zero after sign-in'
                ).toBe(0);
                step++;
            }

            // ── Phase 3g-role-demotion (FG-4): editor → viewer demotion with queued WAL edit ─
            {
                const o2Page = windows[2].page;
                record(
                    'role demotion (FG-4): O2 queues HTTP edit → 403 + /room-token returns viewer role → read-only-kept WAL preserved → editor credentials restored'
                );
                await openFuzzGlyph(o2Page, 'a', FUZZ_STATIONS[0].id);
                const demotionWidthBefore = Number(
                    (snapshot.glyphs['beh-ar'] as any)?.M1?.width ?? 0
                );
                let live403Left = 1;
                let viewerTokenIntercepted = false;
                const isBenignDemotionRouteError = (err: unknown) => {
                    const msg =
                        err instanceof Error ? err.message : String(err);
                    return /Route is already handled|Target page, context or browser has been closed|Request is already handled/i.test(
                        msg
                    );
                };
                const toViewerRoleToken = (token: string): string => {
                    const parts = token.split('.');
                    if (parts.length !== 3) {
                        const header = Buffer.from(
                            JSON.stringify({ alg: 'HS256', typ: 'JWT' })
                        ).toString('base64url');
                        const payload = Buffer.from(
                            JSON.stringify({
                                role: 'viewer',
                                exp: Math.floor(Date.now() / 1000) + 900
                            })
                        ).toString('base64url');
                        return `${header}.${payload}.fuzzsig`;
                    }
                    const payloadJson = JSON.parse(
                        Buffer.from(parts[1], 'base64url').toString('utf8')
                    );
                    payloadJson.role = 'viewer';
                    const nextPayload = Buffer.from(
                        JSON.stringify(payloadJson)
                    ).toString('base64url');
                    return `${parts[0]}.${nextPayload}.${parts[2]}`;
                };
                const o2Live403Handler = async (route: any) => {
                    try {
                        if (
                            route.request().method() === 'POST' &&
                            live403Left > 0
                        ) {
                            live403Left -= 1;
                            await route.fulfill({
                                status: 403,
                                contentType: 'application/json',
                                body: JSON.stringify({
                                    error: 'fuzz simulated 403 role demotion on HTTP /live'
                                })
                            });
                            return;
                        }
                        await route.fallback();
                    } catch (err) {
                        if (!isBenignDemotionRouteError(err)) {
                            throw err;
                        }
                    }
                };
                const o2ViewerTokenHandler = async (route: any) => {
                    try {
                        if (route.request().method() === 'OPTIONS') {
                            await route.fallback();
                            return;
                        }
                        const response = await route.fetch();
                        const body = await response.json().catch(() => null);
                        if (body && typeof body.token === 'string') {
                            viewerTokenIntercepted = true;
                            await route.fulfill({
                                status: response.status(),
                                contentType: 'application/json',
                                body: JSON.stringify({
                                    ...body,
                                    token: toViewerRoleToken(body.token)
                                })
                            });
                            return;
                        }
                        await route.fulfill({ response });
                    } catch (err) {
                        if (!isBenignDemotionRouteError(err)) {
                            throw err;
                        }
                    }
                };
                await o2Page.route('**/live*', o2Live403Handler);
                await o2Page.route(
                    '**/api/cloud/assets/*/room-token*',
                    o2ViewerTokenHandler
                );
                try {
                    const committed = await o2Page.evaluate(() => {
                        const w = window as any;
                        const bridge = w.patchSyncEngine;
                        const drawing = w.currentFontModel
                            ?.findGlyph?.('beh-ar')
                            ?.findDrawingById?.('M1');
                        if (!bridge || !drawing) {
                            return false;
                        }
                        bridge.beginTransaction(
                            'Fuzz role-demotion queued HTTP edit',
                            null,
                            {
                                compileChangeSource: 'keyboard-sidebearing',
                                compileEditType: null
                            }
                        );
                        try {
                            drawing.width = (drawing.width ?? 500) + 4;
                        } finally {
                            bridge.endTransaction();
                        }
                        return true;
                    });
                    expect(
                        committed,
                        'role demotion (FG-4): committed non-active beh-ar width edit on O2'
                    ).toBe(true);
                    await expect
                        .poll(
                            () =>
                                o2Page.evaluate(() => {
                                    const session = (window as any).cloudPlugin
                                        ?._liveSession;
                                    const lc = session?.sessionLifecycleState;
                                    const coreAdapter = session?.coreAdapter;
                                    const wal = session?._wal;
                                    return {
                                        lifecycleKind: lc?.kind ?? null,
                                        writeAccess:
                                            lc?.kind === 'active'
                                                ? lc.writeAccess
                                                : null,
                                        coreOutboundKind:
                                            coreAdapter?.outboundQueueState
                                                ?.kind ?? null,
                                        walUnpersisted:
                                            wal?._unpersisted?.size ?? -1,
                                        walActiveDbOps: wal?._activeDbOps ?? -1
                                    };
                                }),
                            {
                                timeout: 15000,
                                intervals: [50, 100, 250],
                                message:
                                    'role demotion (FG-4): O2 entered read-only with read-only-kept outbound queue and persisted WAL'
                            }
                        )
                        .toEqual({
                            lifecycleKind: 'active',
                            writeAccess: 'read-only',
                            coreOutboundKind: 'read-only-kept',
                            walUnpersisted: 0,
                            walActiveDbOps: 0
                        });
                    const demotedWalPending = await o2Page.evaluate(
                        () =>
                            (window as any).cloudPlugin?._liveSession?._wal
                                ?.pendingCount ?? 0
                    );
                    expect(
                        demotedWalPending,
                        'role demotion (FG-4): O2 preserved unsent edit in IndexedDB WAL while read-only'
                    ).toBeGreaterThan(0);
                    await expect(
                        applyFuzzEdit(
                            o2Page,
                            { kind: 'width', glyph: 'a', master: 'M1', dw: 2 },
                            { skipOpen: true, awaitCloud: false }
                        ),
                        'role demotion (FG-4): O2 refuses new local edits while demoted to viewer'
                    ).rejects.toThrow(/read-only/i);
                    // FG-5 / FG-2: a second write-access-lost signal once
                    // `writeAccess === 'read-only'` must be a strict no-op
                    // (no regression to `losing-write-access`, no duplicate
                    // `onWriteAccessLost` / `onReadOnly` callbacks).
                    const reentryResult = await o2Page.evaluate(async () => {
                        const session = (window as any).cloudPlugin
                            ?._liveSession;
                        if (!session) {
                            return null;
                        }
                        const opts = session._options;
                        const origOnLost = opts?.onWriteAccessLost;
                        const origOnReadOnly = opts?.onReadOnly;
                        let lostCalls = 0;
                        let readOnlyCalls = 0;
                        if (opts) {
                            opts.onWriteAccessLost = (...args: unknown[]) => {
                                lostCalls += 1;
                                return origOnLost?.(...args);
                            };
                            opts.onReadOnly = (...args: unknown[]) => {
                                readOnlyCalls += 1;
                                return origOnReadOnly?.(...args);
                            };
                        }
                        try {
                            await session.keepUnsentEditsAfterWriteAccessLost();
                            const lc = session.sessionLifecycleState;
                            return {
                                lifecycleKind: lc?.kind ?? null,
                                writeAccess:
                                    lc?.kind === 'active'
                                        ? lc.writeAccess
                                        : null,
                                lostCalls,
                                readOnlyCalls
                            };
                        } finally {
                            if (opts) {
                                opts.onWriteAccessLost = origOnLost;
                                opts.onReadOnly = origOnReadOnly;
                            }
                        }
                    });
                    expect(
                        reentryResult,
                        'role demotion (FG-5/FG-2): second keepUnsentEditsAfterWriteAccessLost while read-only is a strict no-op'
                    ).toEqual({
                        lifecycleKind: 'active',
                        writeAccess: 'read-only',
                        lostCalls: 0,
                        readOnlyCalls: 0
                    });
                } finally {
                    await o2Page
                        .unroute('**/live*', o2Live403Handler)
                        .catch(() => {});
                    await o2Page
                        .unroute(
                            '**/api/cloud/assets/*/room-token*',
                            o2ViewerTokenHandler
                        )
                        .catch(() => {});
                }
                expect(
                    live403Left === 0 && viewerTokenIntercepted,
                    'role demotion (FG-4): both HTTP 403 and /room-token viewer-role intercepts fired'
                ).toBe(true);
                // Restore editor credentials by reopening O2 on a clean session
                // (replaying the preserved WAL row from IndexedDB to the room).
                await o2Page.close();
                const restoredO2 = await openCloudWindow(
                    ownerSecondContext,
                    editorHref
                );
                await openEditor(restoredO2.page);
                windows[2].page = restoredO2.page;
                windows[2].errors = restoredO2.errors;
                trafficNames.set(restoredO2.page, 'O2');
                await loadCatalogGlyphs(restoredO2.page);
                snapshot = await checkAll(
                    'after O2 role-demotion WAL recovery',
                    { convergeTimeout: 180000 }
                );
                expect(
                    (snapshot.glyphs['beh-ar'] as any)?.M1?.width,
                    'role demotion (FG-4): O2 pre-demotion WAL edit replayed and converged across all 5 windows'
                ).toBe(demotionWidthBefore + 4);
                step++;
            }

            // ── Phase 3g-offline-pause (FG-5 / FG-1): OfflineEditLimit pause locks both main (I) and linked (L2) ─
            {
                const iPage = windows[3].page;
                const l2Page = windows[4].page;
                record(
                    'offline pause (FG-5/FG-1): I enters OfflineEditLimit paused → both I and linked L2 lock patchSyncEngine and refuse edits → reset restores writability'
                );
                await openFuzzGlyph(iPage, 'beh-ar', FUZZ_STATIONS[0].id);
                await openFuzzGlyph(l2Page, 'beh-ar', FUZZ_STATIONS[0].id);
                const pauseWidthBefore = Number(
                    (snapshot.glyphs['beh-ar'] as any)?.M1?.width ?? 0
                );
                try {
                    await iPage.evaluate(() => {
                        const plugin = (window as any).cloudPlugin;
                        if (!plugin?._offlineEditLimit) {
                            throw new Error(
                                'cloudPlugin._offlineEditLimit missing'
                            );
                        }
                        (window as any).__fuzzOrigReloadWindow =
                            plugin._reloadWindow;
                        plugin._reloadWindow = () => {};
                        plugin._offlineEditLimit.noteStatus('disconnected');
                        plugin._offlineEditLimit._pause();
                    });
                    await expect
                        .poll(
                            async () => {
                                const [iState, l2State] = await Promise.all([
                                    iPage.evaluate(() => {
                                        const w = window as any;
                                        return {
                                            offlineLevel:
                                                w.cloudPlugin?._offlineEditLimit
                                                    ?.level ?? null,
                                            isReadOnly:
                                                w.patchSyncEngine?.isReadOnly?.() ===
                                                true
                                        };
                                    }),
                                    l2Page.evaluate(() => {
                                        const w = window as any;
                                        const relayed =
                                            w.cloudPlugin?.relayedCloudState;
                                        return {
                                            offlineLevel:
                                                relayed?.kind === 'active'
                                                    ? relayed.offlineLevel
                                                    : null,
                                            isReadOnly:
                                                w.patchSyncEngine?.isReadOnly?.() ===
                                                true
                                        };
                                    })
                                ]);
                                return { iState, l2State };
                            },
                            {
                                timeout: 15000,
                                intervals: [25, 50, 100],
                                message:
                                    'offline pause (FG-5/FG-1): both I and linked L2 must report paused and read-only'
                            }
                        )
                        .toEqual({
                            iState: {
                                offlineLevel: 'paused',
                                isReadOnly: true
                            },
                            l2State: {
                                offlineLevel: 'paused',
                                isReadOnly: true
                            }
                        });
                    await expect(
                        applyFuzzEdit(
                            iPage,
                            {
                                kind: 'width',
                                glyph: 'beh-ar',
                                master: 'M1',
                                dw: 3
                            },
                            { skipOpen: true, awaitCloud: false }
                        ),
                        'offline pause (FG-5/FG-1): main window I refuses local edit while offline-paused'
                    ).rejects.toThrow(/paused|read-only/i);
                    await expect(
                        applyFuzzEdit(
                            l2Page,
                            {
                                kind: 'width',
                                glyph: 'beh-ar',
                                master: 'M1',
                                dw: 3
                            },
                            { skipOpen: true, awaitCloud: false }
                        ),
                        'offline pause (FG-5/FG-1): linked window L2 refuses local edit while main is offline-paused'
                    ).rejects.toThrow(/paused|read-only/i);
                    // FG-5 (FG-3): while I is paused and read-only, direct
                    // structural mutations (`moveShapes`/`reorderShapes` and
                    // `_openClosedPathAtNode`) must throw refusal errors and
                    // leave I's in-memory `shapes`/`nodes`/`closed` bit-for-bit
                    // unchanged.
                    const structuralRefusal = await iPage.evaluate(() => {
                        const w = window as any;
                        const font = w.currentFontModel;
                        const preferred = ['n', 'm', 'p', 'beh-ar'];
                        const candidates = [
                            ...preferred
                                .map((name) => font?.findGlyph?.(name))
                                .filter(Boolean),
                            ...(font?.glyphs ?? [])
                        ];
                        let targetGlyphName: string | null = null;
                        let targetPathIndex = -1;
                        let drawing: any = null;
                        for (const glyph of candidates) {
                            const d = glyph?.findDrawingById?.('M1');
                            const shapes = d?.shapes ?? [];
                            if (shapes.length < 2) {
                                continue;
                            }
                            const pathIdx = shapes.findIndex((s: any) => {
                                if (!s?.isPath?.()) return false;
                                const p = s.asPath();
                                return (
                                    p?.closed === true &&
                                    (p?.nodes?.length ?? 0) >= 3
                                );
                            });
                            if (pathIdx >= 0) {
                                targetGlyphName = glyph.name;
                                targetPathIndex = pathIdx;
                                drawing = d;
                                break;
                            }
                        }
                        if (
                            !drawing ||
                            !targetGlyphName ||
                            targetPathIndex < 0
                        ) {
                            throw new Error(
                                'offline pause (FG-5/FG-3): no glyph with >=2 shapes and a closed path found on I'
                            );
                        }
                        const targetPath =
                            drawing.shapes[targetPathIndex].asPath();
                        const beforeShapesJson = JSON.stringify(
                            drawing.data.shapes
                        );
                        const beforeNodesJson = JSON.stringify(
                            targetPath.data.nodes
                        );
                        const beforeClosed = targetPath.data.closed;
                        let reorderError: string | null = null;
                        try {
                            if (typeof drawing.reorderShapes === 'function') {
                                drawing.reorderShapes([0], 'forward');
                            } else {
                                drawing.moveShapes([0], 'forward');
                            }
                        } catch (err) {
                            reorderError =
                                err instanceof Error
                                    ? err.message
                                    : String(err);
                        }
                        const afterReorderDrawing = font
                            .findGlyph(targetGlyphName)
                            ?.findDrawingById?.('M1');
                        const afterReorderPath =
                            afterReorderDrawing?.shapes?.[
                                targetPathIndex
                            ]?.asPath?.();
                        let openPathError: string | null = null;
                        try {
                            afterReorderPath._openClosedPathAtNode(0);
                        } catch (err) {
                            openPathError =
                                err instanceof Error
                                    ? err.message
                                    : String(err);
                        }
                        const afterDrawing = font
                            .findGlyph(targetGlyphName)
                            ?.findDrawingById?.('M1');
                        const afterPath =
                            afterDrawing?.shapes?.[targetPathIndex]?.asPath?.();
                        return {
                            glyphName: targetGlyphName,
                            reorderError,
                            openPathError,
                            shapesUnchanged:
                                JSON.stringify(afterDrawing?.data?.shapes) ===
                                beforeShapesJson,
                            nodesUnchanged:
                                JSON.stringify(afterPath?.data?.nodes) ===
                                beforeNodesJson,
                            closedUnchanged:
                                afterPath?.data?.closed === beforeClosed
                        };
                    });
                    expect(
                        structuralRefusal.reorderError,
                        `offline pause (FG-5/FG-3): moveShapes/reorderShapes on ${structuralRefusal.glyphName} refused while I is offline-paused`
                    ).toMatch(/paused|read-only/i);
                    expect(
                        structuralRefusal.openPathError,
                        `offline pause (FG-5/FG-3): _openClosedPathAtNode on ${structuralRefusal.glyphName} refused while I is offline-paused`
                    ).toMatch(/paused|read-only/i);
                    expect(
                        structuralRefusal.shapesUnchanged,
                        `offline pause (FG-5/FG-3): I in-memory shapes on ${structuralRefusal.glyphName} remained bit-for-bit unchanged`
                    ).toBe(true);
                    expect(
                        structuralRefusal.nodesUnchanged,
                        `offline pause (FG-5/FG-3): I in-memory nodes on ${structuralRefusal.glyphName} remained bit-for-bit unchanged`
                    ).toBe(true);
                    expect(
                        structuralRefusal.closedUnchanged,
                        `offline pause (FG-5/FG-3): I in-memory closed flag on ${structuralRefusal.glyphName} remained bit-for-bit unchanged`
                    ).toBe(true);
                } finally {
                    await iPage
                        .evaluate(() => {
                            const w = window as any;
                            const plugin = w.cloudPlugin;
                            if (plugin?._offlineEditLimit) {
                                plugin._offlineEditLimit.reset();
                                plugin._offlineEditLimit.noteStatus(
                                    'connected'
                                );
                            }
                            if (w.__fuzzOrigReloadWindow) {
                                plugin._reloadWindow = w.__fuzzOrigReloadWindow;
                                delete w.__fuzzOrigReloadWindow;
                            }
                        })
                        .catch(() => {});
                }
                await expect
                    .poll(
                        async () => {
                            const [iState, l2State] = await Promise.all([
                                iPage.evaluate(() => {
                                    const w = window as any;
                                    return {
                                        offlineLevel:
                                            w.cloudPlugin?._offlineEditLimit
                                                ?.level ?? null,
                                        isReadOnly:
                                            w.patchSyncEngine?.isReadOnly?.() ===
                                            true
                                    };
                                }),
                                l2Page.evaluate(() => {
                                    const w = window as any;
                                    const relayed =
                                        w.cloudPlugin?.relayedCloudState;
                                    return {
                                        offlineLevel:
                                            relayed?.kind === 'active'
                                                ? relayed.offlineLevel
                                                : null,
                                        isReadOnly:
                                            w.patchSyncEngine?.isReadOnly?.() ===
                                            true
                                    };
                                })
                            ]);
                            return { iState, l2State };
                        },
                        {
                            timeout: 15000,
                            intervals: [25, 50, 100],
                            message:
                                'offline pause (FG-5/FG-1): both I and linked L2 must return to none and writable after reset'
                        }
                    )
                    .toEqual({
                        iState: {
                            offlineLevel: 'none',
                            isReadOnly: false
                        },
                        l2State: {
                            offlineLevel: 'none',
                            isReadOnly: false
                        }
                    });
                await applyFuzzEdit(
                    l2Page,
                    { kind: 'width', glyph: 'beh-ar', master: 'M1', dw: 3 },
                    { skipOpen: true }
                );
                snapshot = await checkAll('after I/L2 offline-pause recovery', {
                    convergeTimeout: 180000
                });
                expect(
                    (snapshot.glyphs['beh-ar'] as any)?.M1?.width,
                    'offline pause (FG-5/FG-1): L2 edit after recovery converged across all 5 windows'
                ).toBe(pauseWidthBefore + 3);
                step++;
            }

            // ── Phase 3g-token-expiry (FG-4 / CT-212): mid-session Room token expired WS frame ─
            {
                const o2Page = windows[2].page;
                record(
                    'mid-session Room token expired (FG-4): O2 receives synthetic Room token expired WS error frame alongside an edit'
                );
                await openFuzzGlyph(o2Page, 'a', FUZZ_STATIONS[0].id);
                let roomTokenFetches = 0;
                const isBenignRouteError = (err: unknown) => {
                    const msg =
                        err instanceof Error ? err.message : String(err);
                    return /Route is already handled|Target page, context or browser has been closed|Request is already handled/i.test(
                        msg
                    );
                };
                const o2TokenObserver = async (route: any) => {
                    try {
                        if (route.request().method() === 'POST') {
                            roomTokenFetches += 1;
                        }
                        await route.fallback();
                    } catch (err) {
                        if (!isBenignRouteError(err)) {
                            throw err;
                        }
                    }
                };
                try {
                    await o2Page.route('**/room-token*', o2TokenObserver);
                    const injected = await o2Page.evaluate(() => {
                        const w = window as any;
                        const session = w.cloudPlugin?._liveSession;
                        const coreSt =
                            session?.getGlyphTransportState?.('font-core');
                        const core =
                            coreSt &&
                            (coreSt.kind === 'socket' ||
                                coreSt.kind === 'draining' ||
                                coreSt.kind === 'connecting')
                                ? coreSt.adapter
                                : null;
                        if (
                            !core?._ws ||
                            core._ws.readyState !== WebSocket.OPEN
                        ) {
                            return { ok: false, stalePending: false };
                        }
                        w.__fuzzTokenExpiryPrevWs = core._ws;
                        w.__fuzzTokenExpiryPrevToken = session?._token ?? null;
                        core._ws.dispatchEvent(
                            new MessageEvent('message', {
                                data: JSON.stringify({
                                    type: 'error',
                                    message: 'Room token expired'
                                })
                            })
                        );
                        return {
                            ok: true,
                            stalePending: core.isStaleAccessPending === true
                        };
                    });
                    expect(
                        injected,
                        'mid-session Room token expired (FG-4): injected WS error frame set isStaleAccessPending'
                    ).toEqual({ ok: true, stalePending: true });
                    await applyFuzzEdit(
                        o2Page,
                        { kind: 'width', glyph: 'a', master: 'M1', dw: 3 },
                        { skipOpen: true, awaitCloud: false }
                    );
                    await expect
                        .poll(
                            () =>
                                o2Page.evaluate(() => {
                                    const w = window as any;
                                    const session = w.cloudPlugin?._liveSession;
                                    const coreSt =
                                        session?.getGlyphTransportState?.(
                                            'font-core'
                                        );
                                    const core =
                                        coreSt &&
                                        (coreSt.kind === 'socket' ||
                                            coreSt.kind === 'draining' ||
                                            coreSt.kind === 'connecting')
                                            ? coreSt.adapter
                                            : null;
                                    return (
                                        !!core?._ws &&
                                        core._ws !==
                                            w.__fuzzTokenExpiryPrevWs &&
                                        core._ws.readyState ===
                                            WebSocket.OPEN &&
                                        core.initialSyncState?.kind ===
                                            'synced' &&
                                        core.isStaleAccessPending === false &&
                                        !!session?._token &&
                                        session._token !==
                                            w.__fuzzTokenExpiryPrevToken
                                    );
                                }),
                            {
                                timeout: 30000,
                                intervals: [50, 100, 250],
                                message:
                                    'mid-session Room token expired (FG-4): O2 font-core reconnected with fresh token'
                            }
                        )
                        .toBe(true);
                } finally {
                    await o2Page
                        .unroute('**/room-token*', o2TokenObserver)
                        .catch(() => {});
                    await o2Page
                        .evaluate(() => {
                            delete (window as any).__fuzzTokenExpiryPrevWs;
                            delete (window as any).__fuzzTokenExpiryPrevToken;
                        })
                        .catch(() => {});
                }
                expect(
                    roomTokenFetches,
                    'mid-session Room token expired (FG-4): forced fresh /room-token fetch (CT-212)'
                ).toBeGreaterThanOrEqual(1);
                await waitForCloudLiveIdle(o2Page, 60000);
                snapshot = await checkAll(
                    'after mid-session Room token expired',
                    { convergeTimeout: 120000 }
                );
                step++;
            }

            // ── Phase 4: the invitee’s linked window reloads while I has an unsent edit ─
            // Pause I's room HTTP/WS so an edit made on I sits unsent in I's
            // local state while L2 reloads from localhost and bootstraps over
            // BroadcastChannel; once I's room route is restored, I flushes and
            // all 5 windows must converge.
            {
                const isBenignRouteError = (err: unknown) => {
                    const msg =
                        err instanceof Error ? err.message : String(err);
                    return /Route is already handled|Target page, context or browser has been closed|Request is already handled/i.test(
                        msg
                    );
                };
                let blockInviteeRoom = true;
                const inviteeRoomCutHandler = async (route: any) => {
                    try {
                        if (blockInviteeRoom) {
                            await route.abort('failed');
                            return;
                        }
                        await route.fallback();
                    } catch (err) {
                        if (!isBenignRouteError(err)) {
                            throw err;
                        }
                    }
                };
                const behArWidthBeforePhase4 = (
                    snapshot.glyphs['beh-ar'] as any
                )?.M1?.width;
                record('L2 reload (while I has unsent cloud edit)');
                try {
                    await inviteePage.route(
                        '**/room/**',
                        inviteeRoomCutHandler
                    );
                    await inviteePage.evaluate(() => {
                        const states: Map<string, any> | undefined = (
                            window as any
                        ).cloudPlugin?._liveSession?._transportStates;
                        if (!states) return;
                        for (const st of states.values()) {
                            const adapter =
                                st &&
                                (st.kind === 'socket' ||
                                    st.kind === 'draining' ||
                                    st.kind === 'connecting')
                                    ? st.adapter
                                    : null;
                            if (adapter?._ws?.readyState === WebSocket.OPEN) {
                                adapter._ws.close(4000, 'fuzz-l2-reload-cut');
                            }
                        }
                    });
                    await applyFuzzEdit(inviteePage, outlineEdit('o'), {
                        awaitCloud: false
                    });
                    inviteeLinkedErrors.length = 0;
                    // FG-2 (Cycle 70 / CW-211, CW-211b): hook I's
                    // `windowSync._send` so the moment I posts `full-state-end`,
                    // it emits 2 real live transactions on unkeyed `beh-ar/M1`
                    // (`+7`, then `+9`) right into L2's `full-state-end` ->
                    // `fontLoaded` -> `seedWorkerDocumentSet` bootstrap window.
                    await inviteePage.evaluate(() => {
                        const w = window as any;
                        const ws = w.windowSync;
                        if (!ws || typeof ws._send !== 'function') return;
                        const origSend = ws._send.bind(ws);
                        w.__fuzzOrigWindowSyncSend = origSend;
                        w.__fuzzFullStateEndLiveEditsFired = 0;
                        let triggered = false;
                        ws._send = function (message: any) {
                            const result = origSend(message);
                            if (
                                !triggered &&
                                message?.type === 'full-state-end'
                            ) {
                                triggered = true;
                                const commitBehArDelta = (
                                    deltaWidth: number,
                                    label: string
                                ) => {
                                    const bridge = w.patchSyncEngine;
                                    const drawing = w.currentFontModel
                                        ?.findGlyph?.('beh-ar')
                                        ?.findDrawingById?.('M1');
                                    if (!bridge || !drawing) return;
                                    bridge.beginTransaction(label, null, {
                                        compileChangeSource:
                                            'keyboard-sidebearing',
                                        compileEditType: null
                                    });
                                    try {
                                        drawing.width =
                                            (drawing.width ?? 0) + deltaWidth;
                                    } finally {
                                        bridge.endTransaction();
                                    }
                                    w.__fuzzFullStateEndLiveEditsFired += 1;
                                };
                                queueMicrotask(() =>
                                    commitBehArDelta(
                                        7,
                                        'Fuzz mid-seed live edit 1'
                                    )
                                );
                                setTimeout(
                                    () =>
                                        commitBehArDelta(
                                            9,
                                            'Fuzz mid-seed live edit 2'
                                        ),
                                    0
                                );
                            }
                            return result;
                        };
                    });
                    // Inject a stray mid-stream `full-state-glyphs` message
                    // from a foreign transferId while L2 is reloading into
                    // `requested` state (verifies #2103.5: L2 must ignore
                    // foreign `full-state-glyphs` and complete its real
                    // `full-state-begin` -> `applied` bootstrap cleanly).
                    const strayTimer = setInterval(() => {
                        void inviteePage
                            .evaluate(() => {
                                const ws = (window as any).windowSync;
                                ws?._send?.({
                                    type: 'full-state-glyphs',
                                    windowId: ws._bridge?.windowId,
                                    sessionId: ws._sessionId,
                                    transferId: 'fuzz-foreign-transfer',
                                    documents: []
                                });
                            })
                            .catch(() => {});
                    }, 25);
                    try {
                        await inviteeLinkedPage.reload();
                        await waitForCanvasReady(inviteeLinkedPage);
                        await waitForFontLoaded(inviteeLinkedPage);
                        await waitForFullStateSync(inviteeLinkedPage);
                    } finally {
                        clearInterval(strayTimer);
                        await inviteePage
                            .evaluate(() => {
                                const w = window as any;
                                if (
                                    w.windowSync &&
                                    typeof w.__fuzzOrigWindowSyncSend ===
                                        'function'
                                ) {
                                    w.windowSync._send =
                                        w.__fuzzOrigWindowSyncSend;
                                }
                                delete w.__fuzzOrigWindowSyncSend;
                            })
                            .catch(() => {});
                    }
                    await expect
                        .poll(
                            () =>
                                inviteePage.evaluate(
                                    () =>
                                        (window as any)
                                            .__fuzzFullStateEndLiveEditsFired ??
                                        0
                                ),
                            {
                                timeout: 10000,
                                message:
                                    'FG-2 (Cycle 70): both mid-seed live edits fired on I full-state-end'
                            }
                        )
                        .toBe(2);
                    await inviteePage
                        .evaluate(() => {
                            delete (window as any)
                                .__fuzzFullStateEndLiveEditsFired;
                        })
                        .catch(() => {});
                    await waitForBridgeReady(inviteeLinkedPage);
                    await waitForWindowSyncReady(inviteeLinkedPage);
                    await installEditingFontCompileTracker(inviteeLinkedPage);
                    await waitForWindowSyncPeers(
                        inviteePage,
                        inviteeLinkedPage
                    );
                    await openEditor(inviteeLinkedPage);
                } finally {
                    blockInviteeRoom = false;
                    await inviteePage
                        .unroute('**/room/**', inviteeRoomCutHandler)
                        .catch(() => {});
                }
                await waitForCloudLiveIdle(inviteePage, 120000);
                // Exercise MainLivenessState transition: linked-alive ->
                // linked-missing -> linked-alive via real main-heartbeat.
                try {
                    const missingState = await inviteeLinkedPage.evaluate(
                        () => {
                            const ws = (window as any).windowSync;
                            ws?._latchMainMissing?.();
                            return {
                                kind: ws?.mainLivenessState?.kind ?? null,
                                readOnly: ws?.linkedReadOnly === true
                            };
                        }
                    );
                    expect(
                        missingState,
                        'MainLivenessState: _latchMainMissing transitions L2 to linked-missing + readOnly'
                    ).toEqual({ kind: 'linked-missing', readOnly: true });
                } finally {
                    await inviteePage.evaluate(() => {
                        (window as any).windowSync?._sendMainHeartbeat?.();
                    });
                }
                await expect
                    .poll(
                        () =>
                            inviteeLinkedPage.evaluate(() => {
                                const ws = (window as any).windowSync;
                                return {
                                    kind: ws?.mainLivenessState?.kind ?? null,
                                    readOnly: ws?.linkedReadOnly === true
                                };
                            }),
                        {
                            timeout: 15000,
                            message:
                                'MainLivenessState: main-heartbeat recovers L2 to linked-alive + editable'
                        }
                    )
                    .toEqual({ kind: 'linked-alive', readOnly: false });
                snapshot = await checkAll('after L2 reload');
                if (typeof behArWidthBeforePhase4 === 'number') {
                    expect(
                        (snapshot.glyphs['beh-ar'] as any)?.M1?.width,
                        'FG-2 (Cycle 70): both mid-seed live edits (+7, +9) converged across all 5 windows'
                    ).toBe(behArWidthBeforePhase4 + 16);
                }
            }
            // A linked window learns from main whether it may edit; after a
            // reload that takes a moment, and it must not stay read-only.
            const reloadedAt = Date.now();
            await expect
                .poll(
                    () =>
                        inviteeLinkedPage.evaluate(
                            () =>
                                (
                                    window as any
                                ).cloudPlugin?.canMutateCurrentAsset?.() ===
                                true
                        ),
                    {
                        timeout: 30000,
                        message: 'reloaded L2 becomes editable'
                    }
                )
                .toBe(true)
                .catch(async (error) => {
                    const why = await inviteeLinkedPage.evaluate(() => {
                        const w = window as any;
                        const plugin = w.cloudPlugin;
                        const relayed = plugin?.relayedCloudState;
                        return {
                            relayedCanMutate:
                                relayed?.kind === 'active'
                                    ? relayed.canMutate
                                    : null,
                            relayedStatus:
                                relayed?.kind === 'active'
                                    ? relayed.connectionStatus
                                    : null,
                            relayedAssetId:
                                relayed?.kind === 'active'
                                    ? relayed.assetId
                                    : null,
                            connectionStatus: plugin?.connectionStatus,
                            linkedReadOnly: w.windowSync?.linkedReadOnly,
                            role: plugin?.getCurrentAssetRole?.(),
                            assetId: plugin?.getCurrentAssetIdForSharing?.(),
                            liveSession: !!plugin?._liveSession,
                            eligibility: plugin?._eligibility ?? null,
                            cloudBacked:
                                w.fontManager?.currentFont?.isCloudBacked?.()
                        };
                    });
                    const mainWhy = await inviteePage.evaluate(() => {
                        const plugin = (window as any).cloudPlugin;
                        return {
                            canMutate: plugin?.canMutateCurrentAsset?.(),
                            session: plugin?._sessionAllowsMutation?.(),
                            status: plugin?.connectionStatus
                        };
                    });
                    throw new Error(
                        `${error instanceof Error ? error.message : String(error)}\nL2: ${JSON.stringify(why)}\nI: ${JSON.stringify(mainWhy)}`
                    );
                });
            record(`L2 editable ${Date.now() - reloadedAt} ms after the check`);
            const afterReload = outlineEdit('a');
            record(`after reload: L2 ${describeFuzzEdit(afterReload)}`);
            await paintTiles();
            await applyFuzzEdit(inviteeLinkedPage, afterReload);
            snapshot = await checkAll('edit after L2 reload');

            // ── Phase 4a: main window I reloads (L2 auto-closes), then I reopens L2 ─
            record('I reload while L2 is open');
            inviteeErrors.length = 0;
            await inviteePage.reload();
            await expect
                .poll(() => inviteeLinkedPage.isClosed(), {
                    timeout: 15000,
                    message:
                        'L2 auto-closes cleanly when its main window I unloads'
                })
                .toBe(true);
            await waitForCanvasReady(inviteePage);
            await waitForFontLoaded(inviteePage);
            await waitForOpenSessionReady(inviteePage, assetId);
            await waitForBridgeReady(inviteePage);
            await inviteePage.waitForFunction(
                () =>
                    (window as any).cloudPlugin?.connectionStatus ===
                    'connected',
                undefined,
                { timeout: 60000 }
            );
            await installEditingFontCompileTracker(inviteePage);
            await waitForEditingCompile(inviteePage);
            await openEditor(inviteePage);
            await loadCatalogGlyphs(inviteePage);
            record('I reopens fresh linked window L2 after reload');
            const { linked: reopenedL2, errors: reopenedL2Errors } =
                await openLinked(inviteePage);
            windows[4].page = reopenedL2;
            windows[4].errors = reopenedL2Errors;
            trafficNames.set(reopenedL2, 'L2');
            await expect
                .poll(
                    () =>
                        reopenedL2.evaluate(
                            () =>
                                (
                                    window as any
                                ).cloudPlugin?.canMutateCurrentAsset?.() ===
                                true
                        ),
                    {
                        timeout: 30000,
                        message: 'reopened L2 becomes editable after I reload'
                    }
                )
                .toBe(true);
            const afterMainReload = outlineEdit('o');
            record(`after I reload: L2 ${describeFuzzEdit(afterMainReload)}`);
            await paintTiles();
            await applyFuzzEdit(reopenedL2, afterMainReload);
            snapshot = await checkAll('edit on reopened L2 after I reload');

            // ── Phase 4b: an axis is added, edited, mapped and reordered ───
            // Font Info's Add axis without station copies: every station and
            // instance sits at the new axis's default, so no glyph changes.
            record('axis: O2 adds a width axis');
            // O2's tab was closed and reopened above: use its current page.
            const reopenedSecond = windows.find(
                (window) => window.name === 'O2'
            )!.page;
            await reopenedSecond.evaluate(async () => {
                const w = window as any;
                w.fontInfoManager.commitNewAxis(
                    {
                        name: { dflt: 'Width' },
                        tag: 'wdth',
                        min: 75,
                        default: 100,
                        max: 125
                    },
                    100
                );
                await w.patchSyncEngine.waitForPendingCloudCommits?.();
            });
            snapshot = await checkAll('axis added');
            expect(
                ((snapshot.font as any).axes ?? []).map((axis: any) => axis[0]),
                'the font has both axes'
            ).toEqual(['wght', 'wdth']);
            record('axis: I updates wdth max to 150');
            await inviteePage.evaluate(async () => {
                const w = window as any;
                w.fontInfoManager.commitAxisRangeValue(1, 'max', 150);
                await w.patchSyncEngine.waitForPendingCloudCommits?.();
            });
            snapshot = await checkAll('axis range edited');
            expect(
                ((snapshot.font as any).axes ?? [])
                    .find((axis: any) => axis[0] === 'wdth')
                    ?.slice(0, 4),
                'wdth axis max updated'
            ).toEqual(['wdth', 75, 100, 150]);
            record('axis: M hides wdth axis');
            await mainPage.evaluate(async () => {
                const w = window as any;
                w.fontInfoManager.commitAxisHiddenValue(1, true);
                await w.patchSyncEngine.waitForPendingCloudCommits?.();
            });
            snapshot = await checkAll('axis hidden edited');
            expect(
                ((snapshot.font as any).axes ?? []).find(
                    (axis: any) => axis[0] === 'wdth'
                )?.[4],
                'wdth axis hidden flag updated'
            ).toBe(true);
            record('axis: L1 sets non-linear wdth mapping (avar)');
            await linkedPage.evaluate(async () => {
                const w = window as any;
                w.fontInfoManager.commitAxisMapValue(1, [
                    [75, 75],
                    [100, 100],
                    [125, 110],
                    [150, 150]
                ]);
                await w.patchSyncEngine.waitForPendingCloudCommits?.();
            });
            snapshot = await checkAll('axis mapping edited');
            expect(
                ((snapshot.font as any).axes ?? []).find(
                    (axis: any) => axis[0] === 'wdth'
                )?.[5],
                'wdth axis mapping updated'
            ).toEqual([
                [75, 75],
                [100, 100],
                [125, 110],
                [150, 150]
            ]);
            record('axis: O2 reorders wdth ahead of wght');
            await reopenedSecond.evaluate(async () => {
                const w = window as any;
                await w.fontInfoManager.reorderAxesList(1, 0);
                await w.patchSyncEngine.waitForPendingCloudCommits?.();
            });
            snapshot = await checkAll('axes reordered');
            expect(
                ((snapshot.font as any).axes ?? []).map((axis: any) => axis[0]),
                'axes reordered with wdth first'
            ).toEqual(['wdth', 'wght']);

            // Ensure p has a FreeFloating drawing with both axes and a 2-axis
            // variation so axis-tag rename and multi-axis removal verify
            // free-drawing locations and axisRules remapping across all 5
            // windows.
            record('axis: M ensures free drawing + 2-axis variation on p');
            const pHasFreeBeforeAxis = Object.values(layersOf(P)).some(
                (layer) => layer[0] === 'FreeFloating'
            );
            if (!pHasFreeBeforeAxis) {
                await applyFuzzEdit(mainPage, {
                    kind: 'free-drawing',
                    glyph: P,
                    master: 'M1',
                    op: 'add',
                    wght: 500,
                    drawing: null,
                    dx: 0,
                    dy: 0
                });
            }
            await mainPage.evaluate(async () => {
                const w = window as any;
                const font = w.currentFontModel;
                const bridge = w.patchSyncEngine;
                const pGlyph = font.findGlyph('p');
                if (pGlyph) {
                    const freeRaw = (pGlyph.data?.layers ?? []).find(
                        (l: any) => l?.master?.type === 'FreeFloating'
                    );
                    const freeDrawing = freeRaw?.id
                        ? pGlyph.findDrawingById(freeRaw.id)
                        : undefined;
                    if (
                        freeDrawing &&
                        freeDrawing.location?.wdth === undefined
                    ) {
                        bridge.beginTransaction(
                            'Set free drawing wdth location',
                            null,
                            {
                                compileChangeSource: 'font-info',
                                compileEditType: null
                            }
                        );
                        try {
                            freeDrawing.location = {
                                ...(freeDrawing.location ?? { wght: 500 }),
                                wdth: 100
                            };
                        } finally {
                            bridge.endTransaction();
                        }
                    }
                    // Clear any prior 1-axis Phase 1 variation on p first so
                    // its wght range does not overlap the new 2-axis variation
                    // (GSUB FeatureVariations orders more-specific rules first
                    // while compareBinaryWithModel checks model order).
                    for (const existing of [
                        ...(pGlyph.featureVariations ?? [])
                    ]) {
                        pGlyph.removeFeatureVariation(existing);
                    }
                    const rules = [
                        { min: 80, max: 140 },
                        { min: 650, max: 850 }
                    ];
                    pGlyph.addFeatureVariation(rules);
                }
                await w.patchSyncEngine.waitForPendingCloudCommits?.();
            });
            snapshot = await checkAll('multi-axis variation added');

            // FG-1 (CC-1): concurrent Axis.map (font-core) and
            // featureVariation.axisRules (glyph:p) writes from online M and
            // offline O2 must resolve via atomic LWW (never interleaving into
            // 5+ Axis.map pairs / DuplicateMapInput or 3+ positional axisRules
            // / split variation families) and compile with avar + GSUB
            // FeatureVariations parity across all 5 windows.
            {
                const mapO2 = [
                    [75, 75],
                    [100, 100],
                    [125, 115],
                    [150, 150]
                ];
                const mapM = [
                    [75, 75],
                    [100, 100],
                    [125, 130],
                    [150, 150]
                ];
                const rulesO2 = [
                    { min: 85, max: 135 },
                    { min: 600, max: 800 }
                ];
                const rulesM = [
                    { min: 90, max: 145 },
                    { min: 700, max: 880 }
                ];
                record(
                    'axis (FG-1): concurrent Axis.map + featureVariation.axisRules writes from M and offline O2'
                );
                await Promise.all([
                    waitForCloudLiveIdle(mainPage),
                    waitForCloudLiveIdle(reopenedSecond)
                ]);
                await ownerSecondContext.setOffline(true);
                try {
                    await reopenedSecond.evaluate(
                        ({ map, rules }) => {
                            const w = window as any;
                            w.fontInfoManager.commitAxisMapValue(0, map);
                            const pGlyph = w.currentFontModel?.findGlyph?.('p');
                            const fv = pGlyph?.featureVariations?.[0];
                            if (!fv) {
                                throw new Error(
                                    'Phase 4b (FG-1): expected 2-axis featureVariation on p on O2'
                                );
                            }
                            fv.setAxisRules(rules);
                            w.patchSyncEngine?._cloudHold?.flushAll?.();
                        },
                        { map: mapO2, rules: rulesO2 }
                    );
                    await expect
                        .poll(
                            () =>
                                reopenedSecond.evaluate(() => {
                                    const wal = (window as any).cloudPlugin
                                        ?._liveSession?._wal;
                                    if (!wal) {
                                        return false;
                                    }
                                    return (
                                        (wal._unpersisted?.size ?? 0) === 0 &&
                                        (wal._activeDbOps ?? 0) === 0 &&
                                        (wal.pendingCount ?? 0) >= 2
                                    );
                                }),
                            {
                                timeout: 15000,
                                intervals: [20, 40, 80, 150],
                                message:
                                    'axis (FG-1): O2 offline Axis.map + axisRules edits persisted to IndexedDB WAL'
                            }
                        )
                        .toBe(true);
                    await mainPage.evaluate(
                        async ({ map, rules }) => {
                            const w = window as any;
                            w.fontInfoManager.commitAxisMapValue(0, map);
                            const pGlyph = w.currentFontModel?.findGlyph?.('p');
                            const fv = pGlyph?.featureVariations?.[0];
                            if (!fv) {
                                throw new Error(
                                    'Phase 4b (FG-1): expected 2-axis featureVariation on p on M'
                                );
                            }
                            fv.setAxisRules(rules);
                            await w.patchSyncEngine.waitForPendingCloudCommits?.();
                        },
                        { map: mapM, rules: rulesM }
                    );
                    await waitForCloudLiveIdle(mainPage, 120000);
                } finally {
                    await ownerSecondContext.setOffline(false);
                }
                await reopenedSecond.waitForFunction(
                    () =>
                        (window as any).cloudPlugin?.connectionStatus ===
                        'connected',
                    null,
                    { timeout: 90000 }
                );
                await waitForCloudLiveIdle(reopenedSecond, 120000);
                snapshot = await checkAll('concurrent Axis.map + axisRules');
                const convergedMap = ((snapshot.font as any).axes ?? []).find(
                    (axis: any) => axis[0] === 'wdth'
                )?.[5];
                expect(
                    Array.isArray(convergedMap) && convergedMap.length === 4,
                    `axis (FG-1): wdth Axis.map stayed exact length 4 (got ${JSON.stringify(convergedMap)})`
                ).toBe(true);
                expect(
                    [mapM, mapO2],
                    `axis (FG-1): wdth Axis.map converged to one of the two writers (got ${JSON.stringify(convergedMap)})`
                ).toContainEqual(convergedMap);
                const convergedVariationRules = await mainPage.evaluate(() => {
                    const pGlyph = (
                        window as any
                    ).currentFontModel?.findGlyph?.('p');
                    return (pGlyph?.featureVariations ?? []).map(
                        (fv: any) => fv.axisRules
                    );
                });
                expect(
                    convergedVariationRules.length,
                    `axis (FG-1): p kept a single unified variation family (got ${JSON.stringify(convergedVariationRules)})`
                ).toBe(1);
                expect(
                    Array.isArray(convergedVariationRules[0]) &&
                        convergedVariationRules[0].length === 2,
                    `axis (FG-1): p variation axisRules stayed exact length 2 (got ${JSON.stringify(convergedVariationRules[0])})`
                ).toBe(true);
                expect(
                    [rulesM, rulesO2],
                    `axis (FG-1): p variation axisRules converged to one of the two writers (got ${JSON.stringify(convergedVariationRules[0])})`
                ).toContainEqual(convergedVariationRules[0]);
            }

            record('axis: I renames wdth tag to opsz');
            await inviteePage.evaluate(async () => {
                const w = window as any;
                await w.fontInfoManager.commitAxisTagFieldValue(0, 'opsz');
                await w.patchSyncEngine.waitForPendingCloudCommits?.();
            });
            snapshot = await checkAll('axis tag renamed');
            expect(
                ((snapshot.font as any).axes ?? []).map((axis: any) => axis[0]),
                'wdth axis tag renamed to opsz'
            ).toEqual(['opsz', 'wght']);
            for (const st of (snapshot.font as any).stations ?? []) {
                expect(
                    st.location?.opsz,
                    `station ${st.id} location rekeyed to opsz`
                ).toBeDefined();
                expect(
                    st.location?.wdth,
                    `station ${st.id} old wdth location removed`
                ).toBeUndefined();
            }

            record('axis: O2 adds temp slnt axis then removes opsz + slnt');
            await reopenedSecond.evaluate(async () => {
                const w = window as any;
                w.fontInfoManager.commitNewAxis(
                    {
                        name: { dflt: 'Slant' },
                        tag: 'slnt',
                        min: -12,
                        default: 0,
                        max: 0
                    },
                    0
                );
                await w.patchSyncEngine.waitForPendingCloudCommits?.();
            });
            snapshot = await checkAll('temp slnt axis added');
            await reopenedSecond.evaluate(async () => {
                const w = window as any;
                const mgr = w.fontInfoManager;
                const origConfirm = mgr.showDeleteConfirmDialog;
                mgr.showDeleteConfirmDialog = (
                    _msg: string,
                    cb: (ok: boolean) => void
                ) => cb(true);
                try {
                    const axes = w.currentFontModel?.axes ?? [];
                    const removeIndices = new Set<number>();
                    axes.forEach((ax: any, idx: number) => {
                        if (ax.tag === 'opsz' || ax.tag === 'slnt') {
                            removeIndices.add(idx);
                        }
                    });
                    mgr.selectedAxisIndices = removeIndices;
                    await mgr.removeSelectedAxisRecord();
                } finally {
                    mgr.showDeleteConfirmDialog = origConfirm;
                }
                await w.patchSyncEngine.waitForPendingCloudCommits?.();
            });
            snapshot = await checkAll('multi-axis removed');
            expect(
                ((snapshot.font as any).axes ?? []).map((axis: any) => axis[0]),
                'only wght axis remains after multi-axis removal'
            ).toEqual(['wght']);
            for (const st of (snapshot.font as any).stations ?? []) {
                expect(st.location?.opsz).toBeUndefined();
                expect(st.location?.slnt).toBeUndefined();
            }
            for (const inst of (snapshot.font as any).instances ?? []) {
                expect(inst.location?.opsz).toBeUndefined();
                expect(inst.location?.slnt).toBeUndefined();
            }
            const pFreeLayers = Object.values(
                (snapshot.props[P] as any)?.layers ?? {}
            ).filter((layer: any) => layer[0] === 'FreeFloating');
            for (const layer of pFreeLayers as any[]) {
                expect(layer[2]?.opsz).toBeUndefined();
                expect(layer[2]?.slnt).toBeUndefined();
            }

            // FG-2: Removing an axis that makes a variation's axisRules empty
            // (`[]`) or collide with another surviving variation must
            // atomically drop the orphaned/colliding variation layers so
            // compilation succeeds with zero `axisRules: []` / duplicate `.VAR`
            // collisions, and Undo must restore the axis, free-drawing
            // location, and all variation layers cleanly across all 5 windows.
            record(
                'axis (FG-2): O2 adds slnt + empty/colliding variations + free drawing, removes slnt, then undoes'
            );
            try {
                await reopenedSecond.evaluate(async () => {
                    const w = window as any;
                    w.fontInfoManager.commitNewAxis(
                        {
                            name: { dflt: 'Slant' },
                            tag: 'slnt',
                            min: -12,
                            default: 0,
                            max: 0
                        },
                        0
                    );
                    await w.patchSyncEngine.waitForPendingCloudCommits?.();
                });
                await reopenedSecond.evaluate(async () => {
                    const w = window as any;
                    const font = w.currentFontModel;
                    const bridge = w.patchSyncEngine;
                    const pGlyph = font.findGlyph('p');
                    if (pGlyph) {
                        const freeRaw = (pGlyph.data?.layers ?? []).find(
                            (l: any) => l?.master?.type === 'FreeFloating'
                        );
                        const freeDrawing = freeRaw?.id
                            ? pGlyph.findDrawingById(freeRaw.id)
                            : undefined;
                        if (!freeDrawing) {
                            throw new Error(
                                'FG-2: expected a FreeFloating drawing on p'
                            );
                        }
                        bridge.beginTransaction(
                            'Set FG-2 free drawing slnt location',
                            null,
                            {
                                compileChangeSource: 'font-info',
                                compileEditType: null
                            }
                        );
                        try {
                            freeDrawing.location = {
                                ...(freeDrawing.location ?? { wght: 500 }),
                                slnt: -6
                            };
                        } finally {
                            bridge.endTransaction();
                        }
                        for (const existing of [
                            ...(pGlyph.featureVariations ?? [])
                        ]) {
                            pGlyph.removeFeatureVariation(existing);
                        }
                        // Order 2-axis variations before 1-axis slnt-only
                        // variation so GSUB specificity order matches model
                        // order before removal. Removing `slnt` keeps #1 as
                        // `[{ min: 650, max: 850 }]`, drops #2 (collides with
                        // #1), and drops #3 (empty `axisRules: []`).
                        pGlyph.addFeatureVariation([
                            { min: 650, max: 850 },
                            { min: -12, max: -8 }
                        ]);
                        pGlyph.addFeatureVariation([
                            { min: 650, max: 850 },
                            { min: -7, max: -4 }
                        ]);
                        pGlyph.addFeatureVariation([{}, { min: -3, max: -1 }]);
                    }
                    await w.patchSyncEngine.waitForPendingCloudCommits?.();
                });
                snapshot = await checkAll(
                    'FG-2 axis + empty/colliding variations + free drawing added'
                );
                expect(
                    ((snapshot.font as any).axes ?? []).map(
                        (axis: any) => axis[0]
                    ),
                    'FG-2: font has wght + slnt before removal'
                ).toEqual(['wght', 'slnt']);
                const fg2BeforeFreeLayers = Object.values(
                    (snapshot.props[P] as any)?.layers ?? {}
                ).filter((layer: any) => layer[0] === 'FreeFloating');
                expect(
                    fg2BeforeFreeLayers.some(
                        (layer: any) => layer[2]?.slnt === -6
                    ),
                    'FG-2: free drawing has slnt === -6 before removal'
                ).toBe(true);

                await reopenedSecond.evaluate(async () => {
                    const w = window as any;
                    const mgr = w.fontInfoManager;
                    const origConfirm = mgr.showDeleteConfirmDialog;
                    mgr.showDeleteConfirmDialog = (
                        _msg: string,
                        cb: (ok: boolean) => void
                    ) => cb(true);
                    try {
                        const axes = w.currentFontModel?.axes ?? [];
                        const slntIdx = axes.findIndex(
                            (ax: any) => ax.tag === 'slnt'
                        );
                        if (slntIdx >= 0) {
                            mgr.selectedAxisIndices = new Set([slntIdx]);
                            await mgr.removeSelectedAxisRecord();
                        }
                    } finally {
                        mgr.showDeleteConfirmDialog = origConfirm;
                    }
                    await w.patchSyncEngine.waitForPendingCloudCommits?.();
                });
                snapshot = await checkAll(
                    'FG-2 axis removed with empty/colliding variations'
                );
                expect(
                    ((snapshot.font as any).axes ?? []).map(
                        (axis: any) => axis[0]
                    ),
                    'FG-2: only wght remains after slnt removal'
                ).toEqual(['wght']);
                const fg2AfterRemove = await mainPage.evaluate(() => {
                    const w = window as any;
                    const pGlyph = w.currentFontModel?.findGlyph?.('p');
                    const rawLayers = Array.isArray(pGlyph?.data?.layers)
                        ? pGlyph.data.layers
                        : [];
                    const emptyAxisRulesCount = rawLayers.filter(
                        (layer: any) => {
                            const rules =
                                layer?.format_specific?.[
                                    'com.schriftgestalt.Glyphs.attr'
                                ]?.axisRules;
                            return Array.isArray(rules) && rules.length === 0;
                        }
                    ).length;
                    const freeLocations = rawLayers
                        .filter(
                            (layer: any) =>
                                layer?.master?.type === 'FreeFloating'
                        )
                        .map((layer: any) => layer?.location ?? null);
                    return {
                        variationRules: (pGlyph?.featureVariations ?? []).map(
                            (fv: any) => fv.axisRules
                        ),
                        emptyAxisRulesCount,
                        freeLocations
                    };
                });
                expect(
                    fg2AfterRemove.emptyAxisRulesCount,
                    'FG-2: zero layers retain empty axisRules: [] after slnt removal'
                ).toBe(0);
                expect(
                    fg2AfterRemove.variationRules,
                    'FG-2: colliding and empty variations removed, single surviving wght variation kept'
                ).toEqual([[{ min: 650, max: 850 }]]);
                for (const loc of fg2AfterRemove.freeLocations) {
                    expect(
                        loc?.slnt,
                        'FG-2: free drawing slnt coordinate stripped on removal'
                    ).toBeUndefined();
                }

                record('axis (FG-2): O2 undoes slnt removal');
                await reopenedSecond.evaluate(async () => {
                    const w = window as any;
                    w.patchSyncEngine.undo();
                    await w.patchSyncEngine.waitForPendingCloudCommits?.();
                });
                snapshot = await checkAll('FG-2 axis removal undone');
                expect(
                    ((snapshot.font as any).axes ?? []).map(
                        (axis: any) => axis[0]
                    ),
                    'FG-2: undo restores wght + slnt axes'
                ).toEqual(['wght', 'slnt']);
                const fg2AfterUndo = await mainPage.evaluate(() => {
                    const w = window as any;
                    const pGlyph = w.currentFontModel?.findGlyph?.('p');
                    const rawLayers = Array.isArray(pGlyph?.data?.layers)
                        ? pGlyph.data.layers
                        : [];
                    const freeLocations = rawLayers
                        .filter(
                            (layer: any) =>
                                layer?.master?.type === 'FreeFloating'
                        )
                        .map((layer: any) => layer?.location ?? null);
                    return {
                        variationRules: (pGlyph?.featureVariations ?? []).map(
                            (fv: any) => fv.axisRules
                        ),
                        freeLocations
                    };
                });
                expect(
                    fg2AfterUndo.variationRules,
                    'FG-2: undo restores all 3 variations cleanly'
                ).toEqual([
                    [
                        { min: 650, max: 850 },
                        { min: -12, max: -8 }
                    ],
                    [
                        { min: 650, max: 850 },
                        { min: -7, max: -4 }
                    ],
                    [{}, { min: -3, max: -1 }]
                ]);
                expect(
                    fg2AfterUndo.freeLocations.some(
                        (loc: any) => loc?.slnt === -6
                    ),
                    'FG-2: undo restores free drawing slnt location'
                ).toBe(true);
            } finally {
                // FH-49: always remove the temporary slnt axis before Phase 4c.
                const removedCleanupAxis = await reopenedSecond.evaluate(
                    async () => {
                        const w = window as any;
                        const mgr = w.fontInfoManager;
                        const axes = w.currentFontModel?.axes ?? [];
                        const slntIdx = axes.findIndex(
                            (ax: any) => ax.tag === 'slnt'
                        );
                        if (slntIdx < 0) {
                            return false;
                        }
                        const origConfirm = mgr.showDeleteConfirmDialog;
                        mgr.showDeleteConfirmDialog = (
                            _msg: string,
                            cb: (ok: boolean) => void
                        ) => cb(true);
                        try {
                            mgr.selectedAxisIndices = new Set([slntIdx]);
                            await mgr.removeSelectedAxisRecord();
                        } finally {
                            mgr.showDeleteConfirmDialog = origConfirm;
                        }
                        await w.patchSyncEngine.waitForPendingCloudCommits?.();
                        return true;
                    }
                );
                if (removedCleanupAxis) {
                    snapshot = await checkAll('FG-2 cleanup slnt axis removed');
                }
            }

            // ── Phase 4b-copies (FG-2): addAxisWithStationCopies + 2-axis 4-station parity + single-step undo ─
            // Exercises the multi-document Rust WASM `addAxisWithStationCopiesYjs`
            // path (font-core + every glyph shard, including reciprocal
            // background_layer_id pairs and intermediate drawings), verifies
            // 5-window convergence and 2-axis 4-station variable compile parity,
            // then undoes the entire multi-doc topology change in one step.
            {
                const beforeCopyState = await reopenedSecond.evaluate(() => {
                    const font = (window as any).currentFontModel;
                    const pGlyph = font?.findGlyph?.('p');
                    const m1Raw = (pGlyph?.data?.layers ?? []).find(
                        (l: any) => l?.id === 'M1'
                    );
                    return {
                        axisTags: (font?.axes ?? []).map((a: any) =>
                            String(a.tag)
                        ),
                        stationIds: (font?.stations ?? []).map((s: any) =>
                            String(s.id)
                        ),
                        pM1HasBackground: Boolean(m1Raw?.background_layer_id)
                    };
                });
                if (!beforeCopyState.pM1HasBackground) {
                    record(
                        'axis-copies (FG-2): O2 materializes p/M1 background drawing for reciprocal copy check'
                    );
                    await applyFuzzEdit(reopenedSecond, {
                        kind: 'background',
                        glyph: 'p',
                        master: 'M1',
                        op: 'add',
                        dx: 10,
                        dy: 10
                    });
                    snapshot = await checkAll(
                        'FG-2 materialized p/M1 background drawing'
                    );
                }
                const copyM1Id = 'M1_slnt_copy';
                const copyM2Id = 'M2_slnt_copy';
                try {
                    record(
                        'axis-copies (FG-2): O2 runs addAxisWithStationCopies (slnt -12 copying M1 & M2)'
                    );
                    const sourceBgId = await reopenedSecond.evaluate(
                        async ({ newM1Id, newM2Id }) => {
                            const w = window as any;
                            const font = w.currentFontModel;
                            const raw = JSON.parse(font.toJSONString());
                            const srcBgId: string | null =
                                (
                                    font.findGlyph?.('p')?.data?.layers ?? []
                                ).find((l: any) => l?.id === 'M1')
                                    ?.background_layer_id ?? null;
                            const withSlnt = (rec: any, val: number) => ({
                                ...rec,
                                location: {
                                    ...(rec.location ?? {}),
                                    slnt: val
                                }
                            });
                            const existingMasters = (raw.masters ?? []).map(
                                (m: any) => withSlnt(m, 0)
                            );
                            const m1Src = (raw.masters ?? []).find(
                                (m: any) => m.id === 'M1'
                            );
                            const m2Src = (raw.masters ?? []).find(
                                (m: any) => m.id === 'M2'
                            );
                            const m1Copy = {
                                ...withSlnt(
                                    JSON.parse(JSON.stringify(m1Src)),
                                    -12
                                ),
                                id: newM1Id,
                                name: { dflt: 'Regular Slanted' }
                            };
                            const m2Copy = {
                                ...withSlnt(
                                    JSON.parse(JSON.stringify(m2Src)),
                                    -12
                                ),
                                id: newM2Id,
                                name: { dflt: 'Bold Slanted' }
                            };
                            const slntAxis = {
                                name: { dflt: 'Slant' },
                                tag: 'slnt',
                                id: 'slnt',
                                min: -12,
                                default: 0,
                                max: 0,
                                map: [
                                    [-12, -12],
                                    [0, 0]
                                ]
                            };
                            const plan = {
                                axes: [...(raw.axes ?? []), slntAxis],
                                masters: [...existingMasters, m1Copy, m2Copy],
                                instances: (raw.instances ?? []).map((i: any) =>
                                    withSlnt(i, 0)
                                ),
                                axisTag: 'slnt',
                                existingValue: 0,
                                copies: [
                                    {
                                        sourceMasterId: 'M1',
                                        newMasterId: newM1Id,
                                        value: -12
                                    },
                                    {
                                        sourceMasterId: 'M2',
                                        newMasterId: newM2Id,
                                        value: -12
                                    }
                                ],
                                copyIntermediateLayers: true
                            };
                            await font.addAxisWithStationCopies(
                                plan,
                                'Fuzz add slnt axis with station copies'
                            );
                            await w.patchSyncEngine.waitForPendingCloudCommits?.();
                            return srcBgId;
                        },
                        { newM1Id: copyM1Id, newM2Id: copyM2Id }
                    );
                    snapshot = await checkAll(
                        'after addAxisWithStationCopies (2-axis 4-station)',
                        { convergeTimeout: 120000, expectChange: true }
                    );
                    expect(
                        ((snapshot.font as any).axes ?? []).map(
                            (axis: any) => axis[0]
                        ),
                        'FG-2: addAxisWithStationCopies added slnt axis'
                    ).toEqual([...beforeCopyState.axisTags, 'slnt']);
                    // FG-2 (Cycle 87 / CC-1): verify copied stations' LTR + RTL
                    // kerning propagated through Room Layout 2 kerning:* shards
                    // across all 5 windows without leaking into font-core.
                    const expectedCopyM1PairCount =
                        Object.keys(snapshot.kerning.M1 ?? {}).length +
                        Object.keys(snapshot.kerningRtl.M1 ?? {}).length;
                    const expectedCopyM2PairCount =
                        Object.keys(snapshot.kerning.M2 ?? {}).length +
                        Object.keys(snapshot.kerningRtl.M2 ?? {}).length;
                    expect(
                        expectedCopyM1PairCount,
                        'FG-2 (CC-1): M1 has non-empty kerning for non-vacuous copy check'
                    ).toBeGreaterThan(0);
                    expect(
                        expectedCopyM2PairCount,
                        'FG-2 (CC-1): M2 has non-empty kerning for non-vacuous copy check'
                    ).toBeGreaterThan(0);
                    expect(
                        snapshot.kerning[copyM1Id],
                        'FG-2 (CC-1): M1_slnt_copy LTR kerning matches M1 across all 5 windows'
                    ).toEqual(snapshot.kerning.M1);
                    expect(
                        snapshot.kerning[copyM2Id],
                        'FG-2 (CC-1): M2_slnt_copy LTR kerning matches M2 across all 5 windows'
                    ).toEqual(snapshot.kerning.M2);
                    expect(
                        snapshot.kerningRtl[copyM1Id],
                        'FG-2 (CC-1): M1_slnt_copy RTL kerning matches M1 across all 5 windows'
                    ).toEqual(snapshot.kerningRtl.M1);
                    expect(
                        snapshot.kerningRtl[copyM2Id],
                        'FG-2 (CC-1): M2_slnt_copy RTL kerning matches M2 across all 5 windows'
                    ).toEqual(snapshot.kerningRtl.M2);

                    const verifyCopiedOn = async (
                        page: Page,
                        winName: string
                    ) => {
                        const info = await page.evaluate(
                            ({ newM1Id, newM2Id }) => {
                                const font = (window as any).currentFontModel;
                                const stationIds = (font?.stations ?? []).map(
                                    (s: any) => String(s.id)
                                );
                                const pLayers: any[] =
                                    font?.findGlyph?.('p')?.data?.layers ?? [];
                                const copyM1Fg = pLayers.find(
                                    (l: any) =>
                                        !l?.is_background &&
                                        l?.master?.type ===
                                            'DefaultForMaster' &&
                                        l?.master?.master === newM1Id
                                );
                                const copyM2Fg = pLayers.find(
                                    (l: any) =>
                                        !l?.is_background &&
                                        l?.master?.type ===
                                            'DefaultForMaster' &&
                                        l?.master?.master === newM2Id
                                );
                                const copyM1Bg = copyM1Fg?.background_layer_id
                                    ? pLayers.find(
                                          (l: any) =>
                                              l?.id ===
                                              copyM1Fg.background_layer_id
                                      )
                                    : null;
                                return {
                                    stationIds,
                                    hasCopyM1Fg: Boolean(copyM1Fg),
                                    hasCopyM2Fg: Boolean(copyM2Fg),
                                    copyM1FgId: copyM1Fg?.id ?? null,
                                    copyM1FgBgRef:
                                        copyM1Fg?.background_layer_id ?? null,
                                    copyM1BgIsBg:
                                        copyM1Bg?.is_background === true,
                                    copyM1BgFgRef:
                                        copyM1Bg?.background_layer_id ?? null
                                };
                            },
                            { newM1Id: copyM1Id, newM2Id: copyM2Id }
                        );
                        expect(
                            info.stationIds,
                            `FG-2 (${winName}): 4 stations present after addAxisWithStationCopies`
                        ).toEqual([
                            ...beforeCopyState.stationIds,
                            copyM1Id,
                            copyM2Id
                        ]);
                        expect(
                            info.hasCopyM1Fg && info.hasCopyM2Fg,
                            `FG-2 (${winName}): copied default drawings exist on glyph p`
                        ).toBe(true);
                        expect(
                            info.copyM1FgBgRef,
                            `FG-2 (${winName}): copied p/M1_slnt foreground has distinct copied background_layer_id`
                        ).toBeTruthy();
                        expect(
                            info.copyM1FgBgRef,
                            `FG-2 (${winName}): copied background_layer_id does not alias source M1 background`
                        ).not.toBe(sourceBgId);
                        expect(
                            info.copyM1BgIsBg,
                            `FG-2 (${winName}): copied background drawing has is_background === true`
                        ).toBe(true);
                        expect(
                            info.copyM1BgFgRef,
                            `FG-2 (${winName}): copied background reciprocally references copied foreground`
                        ).toBe(info.copyM1FgId);
                        const shardCheck = await inspectLayout2KerningShards(
                            page,
                            [copyM1Id, copyM2Id]
                        );
                        expect(
                            shardCheck.hasLayout2,
                            `FG-2 (CC-1, ${winName}): Room Layout 2 active`
                        ).toBe(true);
                        expect(
                            shardCheck.leakedCoreMasters,
                            `FG-2 (CC-1, ${winName}): font-core masters stripped kerning keys after addAxisWithStationCopies`
                        ).toEqual([]);
                        expect(
                            shardCheck.shardKeysByStation[copyM1Id].length,
                            `FG-2 (CC-1, ${winName}): kerning:* shards store all copied M1_slnt_copy pairs`
                        ).toBe(expectedCopyM1PairCount);
                        expect(
                            shardCheck.shardKeysByStation[copyM2Id].length,
                            `FG-2 (CC-1, ${winName}): kerning:* shards store all copied M2_slnt_copy pairs`
                        ).toBe(expectedCopyM2PairCount);
                    };
                    await verifyCopiedOn(mainPage, 'M');
                    await verifyCopiedOn(inviteePage, 'I');

                    record(
                        'axis-copies (FG-2): O2 undoes addAxisWithStationCopies (or removes stations+axis if collaborator cascade settled)'
                    );
                    const undoOutcome = await reopenedSecond.evaluate(
                        async ({ newM1Id, newM2Id }) => {
                            const w = window as any;
                            const canUndoFont = Boolean(
                                w.patchSyncEngine.canUndo?.(
                                    undefined,
                                    undefined,
                                    undefined,
                                    'font'
                                )
                            );
                            let blockedProblem: {
                                kind?: string;
                                reason?: string;
                                historyAction?: string;
                                historyItemId?: string;
                            } | null = null;
                            const unsubscribe =
                                w.patchSyncEngine.onHistoryReplayProblem?.(
                                    (problem: any) => {
                                        blockedProblem = {
                                            kind: problem?.kind,
                                            reason: problem?.reason,
                                            historyAction:
                                                problem?.historyAction,
                                            historyItemId:
                                                problem?.historyItemId
                                        };
                                    }
                                );
                            let undone: unknown;
                            try {
                                undone = w.patchSyncEngine.undo(
                                    undefined,
                                    undefined,
                                    undefined,
                                    'font'
                                );
                            } finally {
                                unsubscribe?.();
                            }
                            if (undone) {
                                await w.patchSyncEngine.waitForPendingCloudCommits?.();
                                return {
                                    mode: 'undo' as const,
                                    canUndoFont,
                                    blockedProblem,
                                    intactBeforeCleanup: null
                                };
                            }
                            // Collaborator cascade repair (e.g. `I` settling
                            // `a_o/M1_slnt_copy`) legitimately blocks O2's
                            // author-only undo: `canUndo('font')` intentionally
                            // stays `true` so invoking undo announces
                            // `HistoryReplayProblem` (`collaborator-edit`) and
                            // leaves `slnt` + copied stations untouched before
                            // manual cleanup.
                            const font = w.currentFontModel;
                            const mgr = w.fontInfoManager;
                            const stationIdsBeforeCleanup = (
                                font?.stations ?? []
                            ).map((s: any) => s.id);
                            const intactBeforeCleanup = {
                                hasSlnt: (font?.axes ?? []).some(
                                    (ax: any) => ax.tag === 'slnt'
                                ),
                                hasCopyM1:
                                    stationIdsBeforeCleanup.includes(newM1Id),
                                hasCopyM2:
                                    stationIdsBeforeCleanup.includes(newM2Id)
                            };
                            await font.removeStationsByIds?.([
                                newM1Id,
                                newM2Id
                            ]);
                            const slntIdx = (font?.axes ?? []).findIndex(
                                (ax: any) => ax.tag === 'slnt'
                            );
                            if (slntIdx >= 0 && mgr) {
                                const origConfirm = mgr.showDeleteConfirmDialog;
                                mgr.showDeleteConfirmDialog = (
                                    _msg: string,
                                    cb: (ok: boolean) => void
                                ) => cb(true);
                                try {
                                    mgr.selectedAxisIndices = new Set([
                                        slntIdx
                                    ]);
                                    await mgr.removeSelectedAxisRecord();
                                } finally {
                                    mgr.showDeleteConfirmDialog = origConfirm;
                                }
                            }
                            await w.patchSyncEngine.waitForPendingCloudCommits?.();
                            return {
                                mode: 'collaborator-blocked-removed' as const,
                                canUndoFont,
                                blockedProblem,
                                intactBeforeCleanup
                            };
                        },
                        { newM1Id: copyM1Id, newM2Id: copyM2Id }
                    );
                    if (undoOutcome.mode === 'collaborator-blocked-removed') {
                        expect(
                            undoOutcome.canUndoFont,
                            'FG-2 (FH-159): canUndo(font) stays true for collaborator-blocked station-topology item so undo announces HistoryReplayProblem'
                        ).toBe(true);
                        expect(
                            undoOutcome.blockedProblem,
                            'FG-2 (FH-159): refused undo announced collaborator-edit HistoryReplayProblem'
                        ).toMatchObject({
                            kind: 'blocked',
                            reason: 'collaborator-edit',
                            historyAction: 'undo'
                        });
                        expect(
                            undoOutcome.intactBeforeCleanup,
                            'FG-2 (FH-159): refused undo left slnt axis and copied stations intact before manual cleanup'
                        ).toEqual({
                            hasSlnt: true,
                            hasCopyM1: true,
                            hasCopyM2: true
                        });
                    }
                    snapshot = await checkAll(
                        undoOutcome.mode === 'undo'
                            ? 'after single-step undo of addAxisWithStationCopies'
                            : 'after removing copied stations and slnt axis (author-only undo blocked by collaborator cascade)',
                        { convergeTimeout: 120000, expectChange: true }
                    );
                    expect(
                        ((snapshot.font as any).axes ?? []).map(
                            (axis: any) => axis[0]
                        ),
                        'FG-2: undo removed slnt axis across all 5 windows'
                    ).toEqual(beforeCopyState.axisTags);
                    expect(
                        snapshot.kerning[copyM1Id],
                        'FG-2 (CC-1): undo/cleanup cleared M1_slnt_copy LTR kerning'
                    ).toBeUndefined();
                    expect(
                        snapshot.kerning[copyM2Id],
                        'FG-2 (CC-1): undo/cleanup cleared M2_slnt_copy LTR kerning'
                    ).toBeUndefined();
                    expect(
                        snapshot.kerningRtl[copyM1Id],
                        'FG-2 (CC-1): undo/cleanup cleared M1_slnt_copy RTL kerning'
                    ).toBeUndefined();
                    expect(
                        snapshot.kerningRtl[copyM2Id],
                        'FG-2 (CC-1): undo/cleanup cleared M2_slnt_copy RTL kerning'
                    ).toBeUndefined();
                    for (const [page, winName] of [
                        [mainPage, 'M'],
                        [inviteePage, 'I']
                    ] as const) {
                        const afterUndo = await page.evaluate(
                            ({ newM1Id, newM2Id }) => {
                                const font = (window as any).currentFontModel;
                                const stationIds = (font?.stations ?? []).map(
                                    (s: any) => String(s.id)
                                );
                                const orphanLayers = (
                                    font?.findGlyph?.('p')?.data?.layers ?? []
                                ).filter(
                                    (l: any) =>
                                        l?.master?.master === newM1Id ||
                                        l?.master?.master === newM2Id ||
                                        String(l?.id ?? '').includes(newM1Id) ||
                                        String(l?.id ?? '').includes(newM2Id)
                                );
                                return {
                                    stationIds,
                                    orphanCount: orphanLayers.length
                                };
                            },
                            { newM1Id: copyM1Id, newM2Id: copyM2Id }
                        );
                        expect(
                            afterUndo.stationIds,
                            `FG-2 (${winName}): stations restored to 2 after single-step undo`
                        ).toEqual(beforeCopyState.stationIds);
                        expect(
                            afterUndo.orphanCount,
                            `FG-2 (${winName}): zero orphaned copied layers on glyph p after single-step undo`
                        ).toBe(0);
                        const shardCheck = await inspectLayout2KerningShards(
                            page,
                            [copyM1Id, copyM2Id]
                        );
                        expect(
                            shardCheck.leakedCoreMasters,
                            `FG-2 (CC-1, ${winName}): font-core masters stripped kerning keys after undo/cleanup`
                        ).toEqual([]);
                        expect(
                            shardCheck.shardKeysByStation[copyM1Id],
                            `FG-2 (CC-1, ${winName}): zero orphaned M1_slnt_copy keys in kerning:* shards after undo/cleanup`
                        ).toEqual([]);
                        expect(
                            shardCheck.shardKeysByStation[copyM2Id],
                            `FG-2 (CC-1, ${winName}): zero orphaned M2_slnt_copy keys in kerning:* shards after undo/cleanup`
                        ).toEqual([]);
                    }
                } finally {
                    // FH-49: always remove copied stations and slnt axis before Phase 4c.
                    const cleanedUp = await reopenedSecond
                        .evaluate(
                            async ({ newM1Id, newM2Id }) => {
                                const w = window as any;
                                const font = w.currentFontModel;
                                const mgr = w.fontInfoManager;
                                let changed = false;
                                const staleIds = (font?.stations ?? [])
                                    .map((s: any) => String(s.id))
                                    .filter(
                                        (id: string) =>
                                            id === newM1Id || id === newM2Id
                                    );
                                if (staleIds.length > 0) {
                                    await font.removeStationsByIds?.(staleIds);
                                    changed = true;
                                }
                                const slntIdx = (font?.axes ?? []).findIndex(
                                    (ax: any) => ax.tag === 'slnt'
                                );
                                if (slntIdx >= 0 && mgr) {
                                    const origConfirm =
                                        mgr.showDeleteConfirmDialog;
                                    mgr.showDeleteConfirmDialog = (
                                        _msg: string,
                                        cb: (ok: boolean) => void
                                    ) => cb(true);
                                    try {
                                        mgr.selectedAxisIndices = new Set([
                                            slntIdx
                                        ]);
                                        await mgr.removeSelectedAxisRecord();
                                        changed = true;
                                    } finally {
                                        mgr.showDeleteConfirmDialog =
                                            origConfirm;
                                    }
                                }
                                if (changed) {
                                    await w.patchSyncEngine.waitForPendingCloudCommits?.();
                                }
                                return changed;
                            },
                            { newM1Id: copyM1Id, newM2Id: copyM2Id }
                        )
                        .catch(() => false);
                    if (cleanedUp) {
                        snapshot = await checkAll(
                            'FG-2 cleanup addAxisWithStationCopies'
                        );
                    }
                }
            }

            // ── Phase 4c: instance reorder + rename + binary export parity ─
            record('instances: M reorders and renames named instance');
            await mainPage.evaluate(async () => {
                const w = window as any;
                const font = w.currentFontModel;
                if ((font?.instances ?? []).length < 2) {
                    const list = JSON.parse(
                        JSON.stringify(font.instances ?? [])
                    );
                    list.push({
                        id: 'fuzz-extra-inst',
                        name: { dflt: 'Fuzz Extra' },
                        location: { wght: 700 },
                        custom_names: {},
                        variable: false,
                        format_specific: {}
                    });
                    w.fontInfoManager.commitInstancesListChange?.(
                        'Add fuzz instance',
                        list
                    );
                }
                if ((font?.instances ?? []).length >= 2) {
                    w.fontInfoManager.reorderInstancesList(1, 0);
                    w.fontInfoManager.commitInstanceNameFieldValue(0, {
                        dflt: 'Fuzz Reordered'
                    });
                }
                await w.patchSyncEngine.waitForPendingCloudCommits?.();
            });
            snapshot = await checkAll('instances reordered and renamed');

            // Verify Font Info set + clear of prototype-getter optional fields
            // (`font.note`, `instance.linked_style`, `font.custom_ot_values`)
            // converges cleanly across all 5 windows with zero local divergence.
            record(
                'font-info: M sets and clears note, linked_style, and custom_ot_values'
            );
            await mainPage.evaluate(async () => {
                const w = window as any;
                const mgr = w.fontInfoManager;
                mgr.commitRootFontFieldValue('note', 'fuzz-temp-note');
                mgr.commitInstanceFieldValue(0, 'linked_style', 'Regular');
                mgr.commitCustomOTValue('os2_us_weight_class', 500);
                mgr.commitCustomOTValue(
                    'os2_panose',
                    [2, 0, 6, 3, 0, 0, 0, 0, 0, 0]
                );
                await w.patchSyncEngine.waitForPendingCloudCommits?.();
            });
            snapshot = await checkAll('font-info optional fields set');
            expect((snapshot.font as any).info?.note).toBe('fuzz-temp-note');
            expect(
                ((snapshot.font as any).instances ?? [])[0]?.linked_style
            ).toBe('Regular');
            expect(
                (snapshot.font as any).info?.custom_ot_values
                    ?.os2_us_weight_class
            ).toBe(500);
            expect(
                (snapshot.font as any).info?.custom_ot_values?.os2_panose
            ).toEqual([2, 0, 6, 3, 0, 0, 0, 0, 0, 0]);

            // FG-1 (CC-1): concurrent os2_panose writes from M and offline O2
            // must resolve via atomic LWW to an exact 10-byte array matching
            // one writer (never merging into 11+ elements) and compile into
            // OS/2.panose across all 5 windows.
            {
                const o2Page = windows[2].page;
                const panoseO2 = [2, 0, 5, 3, 2, 0, 0, 2, 0, 4];
                const panoseM = [2, 0, 7, 4, 3, 1, 0, 2, 0, 3];
                record(
                    'font-info (FG-1): concurrent os2_panose writes from M and offline O2'
                );
                await Promise.all([
                    waitForCloudLiveIdle(mainPage),
                    waitForCloudLiveIdle(o2Page)
                ]);
                await ownerSecondContext.setOffline(true);
                try {
                    await o2Page.evaluate((panose) => {
                        const w = window as any;
                        w.fontInfoManager.commitCustomOTValue(
                            'os2_panose',
                            panose
                        );
                        w.patchSyncEngine?._cloudHold?.flushAll?.();
                    }, panoseO2);
                    await expect
                        .poll(
                            () =>
                                o2Page.evaluate(() => {
                                    const wal = (window as any).cloudPlugin
                                        ?._liveSession?._wal;
                                    if (!wal) {
                                        return false;
                                    }
                                    return (
                                        (wal._unpersisted?.size ?? 0) === 0 &&
                                        (wal._activeDbOps ?? 0) === 0 &&
                                        (wal.pendingCount ?? 0) > 0
                                    );
                                }),
                            {
                                timeout: 15000,
                                intervals: [20, 40, 80, 150],
                                message:
                                    'font-info (FG-1): O2 offline os2_panose edit persisted to IndexedDB WAL'
                            }
                        )
                        .toBe(true);
                    await mainPage.evaluate(async (panose) => {
                        const w = window as any;
                        w.fontInfoManager.commitCustomOTValue(
                            'os2_panose',
                            panose
                        );
                        await w.patchSyncEngine.waitForPendingCloudCommits?.();
                    }, panoseM);
                    await waitForCloudLiveIdle(mainPage, 120000);
                } finally {
                    await ownerSecondContext.setOffline(false);
                }
                await o2Page.waitForFunction(
                    () =>
                        (window as any).cloudPlugin?.connectionStatus ===
                        'connected',
                    null,
                    { timeout: 90000 }
                );
                await waitForCloudLiveIdle(o2Page, 120000);
                snapshot = await checkAll('concurrent os2_panose');
                const convergedPanose = (snapshot.font as any).info
                    ?.custom_ot_values?.os2_panose;
                expect(
                    Array.isArray(convergedPanose) &&
                        convergedPanose.length === 10,
                    `font-info (FG-1): os2_panose stayed exact length 10 (got ${JSON.stringify(convergedPanose)})`
                ).toBe(true);
                expect(
                    [panoseM, panoseO2],
                    `font-info (FG-1): os2_panose converged to one of the two writers (got ${JSON.stringify(convergedPanose)})`
                ).toContainEqual(convergedPanose);
            }
            await mainPage.evaluate(async () => {
                const w = window as any;
                const mgr = w.fontInfoManager;
                mgr.commitRootFontFieldValue('note', undefined);
                mgr.commitInstanceFieldValue(0, 'linked_style', undefined);
                const otKeys = Object.keys(
                    w.currentFontModel?.custom_ot_values ?? {}
                );
                for (const key of otKeys) {
                    mgr.commitCustomOTValue(key, undefined);
                }
                await w.patchSyncEngine.waitForPendingCloudCommits?.();
            });
            snapshot = await checkAll('font-info optional fields cleared');
            expect((snapshot.font as any).info?.note).toBeNull();
            expect(
                ((snapshot.font as any).instances ?? [])[0]?.linked_style
            ).toBeNull();
            expect((snapshot.font as any).info?.custom_ot_values).toBeNull();

            // Verify localized font.names (`de`) + station custom_ot_values
            // set and clear converge cleanly across all 5 windows.
            record(
                'font-info: M sets and clears localized family_name[de] and station custom_ot_values'
            );
            await mainPage.evaluate(async () => {
                const w = window as any;
                const mgr = w.fontInfoManager;
                const font = w.currentFontModel;
                const prevFamily = { ...(font?.names?.family_name ?? {}) };
                mgr.commitNameFieldValue?.('family_name', {
                    ...prevFamily,
                    de: 'Fuzz Deutsch'
                });
                const bridge = w.patchSyncEngine;
                bridge.beginTransaction('Set station custom_ot_values', null, {
                    compileChangeSource: 'font-info',
                    compileEditType: null
                });
                try {
                    const st = font.stations.find((s: any) => s.id === 'M1');
                    if (st) {
                        st.custom_ot_values = {
                            ...(st.custom_ot_values ?? {}),
                            os2_us_weight_class: 350
                        };
                    }
                } finally {
                    bridge.endTransaction();
                }
                await bridge.waitForPendingCloudCommits?.();
            });
            snapshot = await checkAll(
                'localized name and station custom OT set'
            );
            await mainPage.evaluate(async () => {
                const w = window as any;
                const mgr = w.fontInfoManager;
                const font = w.currentFontModel;
                const nextFamily = { ...(font?.names?.family_name ?? {}) };
                delete nextFamily.de;
                mgr.commitNameFieldValue?.('family_name', nextFamily);
                const bridge = w.patchSyncEngine;
                bridge.beginTransaction(
                    'Clear station custom_ot_values',
                    null,
                    {
                        compileChangeSource: 'font-info',
                        compileEditType: null
                    }
                );
                try {
                    const st = font.stations.find((s: any) => s.id === 'M1');
                    if (st) {
                        st.custom_ot_values = {};
                    }
                } finally {
                    bridge.endTransaction();
                }
                await bridge.waitForPendingCloudCommits?.();
            });
            snapshot = await checkAll(
                'localized name and station custom OT cleared'
            );

            // ── Phase 4c-features: #feature author-only undo/redo, class rename & automatic flag ─
            // Extends FH-44 (`feature:ss01:1`) while honoring FH-30 (isolated
            // from canvas redo): verifies `automatic` flag parity, class rename
            // with `@class` reference rewrite + undo, and cross-author refusal
            // on `feature:ss01:1`.
            {
                record(
                    'features: M toggles ss01 automatic flag and renames @fuzz class'
                );
                await mainPage.evaluate(async () => {
                    const w = window as any;
                    const font = w.currentFontModel;
                    const bridge = w.patchSyncEngine;
                    const ss01Entry = (font?.features?.features ?? []).find(
                        (e: any) => e?.[0] === 'ss01'
                    );
                    if (!ss01Entry) return;
                    bridge.beginTransaction(
                        'Toggle ss01 automatic on',
                        {
                            type: 'feature',
                            key: 'feature:ss01:1',
                            label: 'ss01'
                        },
                        {
                            compileChangeSource: 'feature-code',
                            compileEditType: 'feature'
                        }
                    );
                    try {
                        const features = JSON.parse(
                            JSON.stringify(font.features)
                        );
                        const target = (features.features ?? []).find(
                            (e: any) => e?.[0] === 'ss01'
                        );
                        if (target?.[1]) {
                            target[1].automatic = true;
                        }
                        font.features = features;
                    } finally {
                        bridge.endTransaction();
                    }
                    await bridge.waitForPendingCloudCommits?.();
                });
                snapshot = await checkAll('ss01 automatic on');
                expect(
                    (snapshot.featureSet as any)?.automatic?.ss01,
                    'ss01 automatic=true converged across all 5 windows'
                ).toBe(true);

                await mainPage.evaluate(async () => {
                    const w = window as any;
                    const font = w.currentFontModel;
                    const bridge = w.patchSyncEngine;
                    bridge.beginTransaction(
                        'Toggle ss01 automatic off',
                        {
                            type: 'feature',
                            key: 'feature:ss01:1',
                            label: 'ss01'
                        },
                        {
                            compileChangeSource: 'feature-code',
                            compileEditType: 'feature'
                        }
                    );
                    try {
                        const features = JSON.parse(
                            JSON.stringify(font.features)
                        );
                        const target = (features.features ?? []).find(
                            (e: any) => e?.[0] === 'ss01'
                        );
                        if (target?.[1]) {
                            target[1].automatic = false;
                        }
                        font.features = features;
                    } finally {
                        bridge.endTransaction();
                    }
                    await bridge.waitForPendingCloudCommits?.();
                });
                snapshot = await checkAll('ss01 automatic off');
                expect(
                    (snapshot.featureSet as any)?.automatic?.ss01,
                    'ss01 automatic=false converged across all 5 windows'
                ).toBe(false);

                await mainPage.evaluate(async () => {
                    const w = window as any;
                    const font = w.currentFontModel;
                    const bridge = w.patchSyncEngine;
                    bridge.beginTransaction(
                        'Rename class fuzz to fuzzRenamed',
                        {
                            type: 'class',
                            key: 'class:fuzzRenamed',
                            label: 'fuzzRenamed'
                        },
                        {
                            compileChangeSource: 'feature-code',
                            compileEditType: 'feature'
                        }
                    );
                    try {
                        const features = JSON.parse(
                            JSON.stringify(font.features)
                        );
                        const existing = features.classes?.fuzz ?? {
                            code: 'a o'
                        };
                        delete features.classes.fuzz;
                        features.classes.fuzzRenamed = existing;
                        const target = (features.features ?? []).find(
                            (e: any) => e?.[0] === 'ss01'
                        );
                        if (target?.[1]) {
                            target[1].code =
                                'sub adieresis by adieresis.ss01; # @fuzzRenamed';
                        }
                        font.features = features;
                    } finally {
                        bridge.endTransaction();
                    }
                    await bridge.waitForPendingCloudCommits?.();
                });
                snapshot = await checkAll('class fuzz renamed to fuzzRenamed');
                expect(
                    (snapshot.featureSet as any)?.classes?.fuzzRenamed,
                    'renamed class fuzzRenamed present across all 5 windows'
                ).toBeDefined();

                record('features: M undoes class rename on class:fuzzRenamed');
                await mainPage.evaluate(async () => {
                    const w = window as any;
                    w.patchSyncEngine.undo(
                        undefined,
                        undefined,
                        'class:fuzzRenamed',
                        'feature'
                    );
                    await w.patchSyncEngine.waitForPendingCloudCommits?.();
                });
                snapshot = await checkAll('class rename undone');
                expect(
                    (snapshot.featureSet as any)?.classes?.fuzz,
                    'class fuzz restored after undo'
                ).toBeDefined();
                expect(
                    (snapshot.featureSet as any)?.classes?.fuzzRenamed,
                    'class fuzzRenamed removed after undo'
                ).toBeUndefined();

                // Author-only undo on feature:ss01:1: M edits ss01, O2 edits
                // ss01, M's undo must be refused while O2's undo succeeds.
                const mFeatureMark = 9101;
                const o2FeatureMark = 9102;
                record('features: M edits ss01 then O2 edits ss01');
                await applyFuzzEdit(mainPage, {
                    kind: 'feature',
                    master: 'M1',
                    value: mFeatureMark
                });
                await converge('after M ss01 edit', 90000);
                await applyFuzzEdit(windows[2].page, {
                    kind: 'feature',
                    master: 'M1',
                    value: o2FeatureMark
                });
                snapshot = await checkAll('after O2 ss01 edit');
                const o2FeatureCode = snapshot.features;
                record(
                    'features: M attempts author-only undo on feature:ss01:1 (must be refused)'
                );
                await mainPage.evaluate(async () => {
                    const w = window as any;
                    try {
                        w.patchSyncEngine.undo(
                            undefined,
                            undefined,
                            'feature:ss01:1',
                            'feature'
                        );
                    } catch {
                        // Refused by author-only undo.
                    }
                    await w.patchSyncEngine.waitForPendingCloudCommits?.();
                });
                snapshot = await checkAll('after M refused ss01 undo');
                expect(
                    snapshot.features,
                    'author-only feature undo: M could not revert O2 ss01 edit'
                ).toBe(o2FeatureCode);

                record(
                    'features: O2 undoes and redoes own feature:ss01:1 edit'
                );
                await windows[2].page.evaluate(async () => {
                    const w = window as any;
                    w.patchSyncEngine.undo(
                        undefined,
                        undefined,
                        'feature:ss01:1',
                        'feature'
                    );
                    await w.patchSyncEngine.waitForPendingCloudCommits?.();
                });
                snapshot = await checkAll('after O2 ss01 undo');
                expect(
                    snapshot.features,
                    'author-only feature undo: O2 reverted own ss01 edit'
                ).toContain(`# fuzz mark ${mFeatureMark}`);

                await windows[2].page.evaluate(async () => {
                    const w = window as any;
                    w.patchSyncEngine.redo(
                        undefined,
                        undefined,
                        'feature:ss01:1',
                        'feature'
                    );
                    await w.patchSyncEngine.waitForPendingCloudCommits?.();
                });
                snapshot = await checkAll('after O2 ss01 redo');
                expect(
                    snapshot.features,
                    'author-only feature redo: O2 restored own ss01 edit'
                ).toBe(o2FeatureCode);
                step++;
            }

            // ── Phase 4d: linked live preview cross-glyph station-layerId isolation ─
            // Verifies #1877.1: while M streams a live drag preview of a/M1 to
            // linked window L1, O2 commits an unrelated edit to p/M1 (same
            // station layerId `M1`). When M cancels the drag (`endLivePreview`),
            // L1 must still revert a/M1 with zero model-vs-document drift.
            {
                const pContour = contoursOf(P)[0];
                const pNodesBefore =
                    pContour !== undefined
                        ? ((snapshot.glyphs[P] as any)?.M1?.shapes?.[pContour]
                              ?.nodes ?? [])
                        : [];
                const aNodesBefore =
                    (snapshot.glyphs.a as any)?.M1?.shapes?.[0]?.nodes ?? [];
                if (
                    pContour !== undefined &&
                    pNodesBefore.length >= 3 &&
                    aNodesBefore.length >= 1
                ) {
                    const aN0YBefore = aNodesBefore[0][1];
                    const pN2YBefore = pNodesBefore[2][1];
                    record(
                        'live preview isolation: M previews a/M1, O2 commits p/M1, M cancels preview'
                    );
                    try {
                        await mainPage.evaluate(() => {
                            const w = window as any;
                            const glyph = w.currentFontModel?.findGlyph?.('a');
                            const drawing = glyph?.findDrawingById?.('M1');
                            if (!drawing) return;
                            const cloned = JSON.parse(
                                JSON.stringify(drawing.data)
                            );
                            if (cloned?.shapes?.[0]?.nodes?.[0]) {
                                cloned.shapes[0].nodes[0].y =
                                    Number(cloned.shapes[0].nodes[0].y) + 77;
                            }
                            const record = {
                                glyphName: 'a',
                                layerId: 'M1',
                                layerData: cloned
                            };
                            w.windowSync?.queueLivePreview?.({
                                overlay: [record],
                                model: [record],
                                compile: null
                            });
                        });
                        await expect
                            .poll(
                                () =>
                                    linkedPage.evaluate(
                                        () =>
                                            (window as any).windowSync
                                                ?._livePreviewReceiver
                                                ?.isPreviewing === true
                                    ),
                                {
                                    timeout: 15000,
                                    message:
                                        'live preview isolation: L1 entered active live preview for a/M1'
                                }
                            )
                            .toBe(true);
                        await applyFuzzEdit(windows[2].page, {
                            kind: 'outline',
                            glyph: P,
                            master: 'M1',
                            shape: pContour,
                            node: 2,
                            dx: 0,
                            dy: 9
                        });
                        await expect
                            .poll(
                                () =>
                                    linkedPage.evaluate(
                                        ({ shape, expectedY }) => {
                                            const node = (
                                                window as any
                                            ).currentFontModel
                                                ?.findGlyph?.('p')
                                                ?.findDrawingById?.('M1')
                                                ?.shapes?.[shape]?.asPath?.()
                                                ?.nodes?.[2];
                                            return node?.y === expectedY;
                                        },
                                        {
                                            shape: pContour,
                                            expectedY: pN2YBefore + 9
                                        }
                                    ),
                                {
                                    timeout: 30000,
                                    message:
                                        'live preview isolation: L1 received O2 p/M1 commit during M a/M1 preview'
                                }
                            )
                            .toBe(true);
                    } finally {
                        await mainPage
                            .evaluate(() => {
                                (window as any).windowSync?.endLivePreview?.();
                            })
                            .catch(() => {});
                    }
                    await expect
                        .poll(
                            () =>
                                linkedPage.evaluate(
                                    () =>
                                        (window as any).currentFontModel
                                            ?.findGlyph?.('a')
                                            ?.findDrawingById?.('M1')
                                            ?.paths?.[0]?.nodes?.[0]?.y
                                ),
                            {
                                timeout: 15000,
                                message:
                                    'live preview isolation: L1 reverted cancelled a/M1 preview after unrelated p/M1 commit'
                            }
                        )
                        .toBe(aN0YBefore);
                    const l1Drift = await readModelVsDocuments(linkedPage, [
                        ['a', 'M1']
                    ]);
                    expect(
                        l1Drift[0],
                        'live preview isolation: L1 a/M1 has zero model-vs-document drift'
                    ).not.toContain('DRIFTED');
                    snapshot = await checkAll(
                        'after linked live preview isolation',
                        { convergeTimeout: 90000 }
                    );
                    step++;
                }
            }

            // ── Phase 4d-kerning (FG-4): live kerning preview no-op revert & commit parity ─
            // Verifies FG-1: a live kerning preview burst (+20 then -20 back to
            // the stored value) clears both JS fusedPreviewOverlayState and
            // Rust PREVIEW_KERNING_OVERLAY so editingFont reverts to
            // authoritative kerning, and a real +30 commit converges across all
            // 5 windows with full GPOS binary parity.
            {
                const initialAO = Number(snapshot.kerning.M1?.['a:o'] ?? 0);
                record(
                    `live kerning preview: M no-op revert (${initialAO} -> ${initialAO + 20} -> ${initialAO}) then commit (${initialAO + 30})`
                );
                try {
                    const noopSupported = await mainPage.evaluate((baseVal) => {
                        const w = window as any;
                        const canvas = w.glyphCanvas;
                        const station = (
                            w.currentFontModel?.stations ?? []
                        ).find((s: any) => s.id === 'M1');
                        if (
                            !canvas ||
                            !station ||
                            typeof canvas.pushLiveKerningPreview !==
                                'function' ||
                            typeof canvas.flushLiveKerningPreview !== 'function'
                        ) {
                            return false;
                        }
                        const writeKey = 'M1:ltr:a:o';
                        const ctx = {
                            station,
                            selectedFirstKey: 'a',
                            selectedSecondKey: 'o',
                            isRTL: false,
                            selectedValue: baseVal
                        };
                        canvas.pushLiveKerningPreview(
                            writeKey,
                            baseVal + 20,
                            ctx,
                            { isDrag: true, focusCanvas: false }
                        );
                        return true;
                    }, initialAO);
                    if (noopSupported) {
                        await waitForEditingCompile(mainPage);
                        await mainPage.evaluate(async (baseVal) => {
                            const w = window as any;
                            const canvas = w.glyphCanvas;
                            const station = (
                                w.currentFontModel?.stations ?? []
                            ).find((s: any) => s.id === 'M1');
                            const writeKey = 'M1:ltr:a:o';
                            const ctx = {
                                station,
                                selectedFirstKey: 'a',
                                selectedSecondKey: 'o',
                                isRTL: false,
                                selectedValue: baseVal
                            };
                            canvas.pushLiveKerningPreview(
                                writeKey,
                                baseVal,
                                ctx,
                                { isDrag: true, focusCanvas: false }
                            );
                            canvas.flushLiveKerningPreview();
                            await w.patchSyncEngine?.waitForPendingCloudCommits?.();
                        }, initialAO);
                        await waitForEditingCompile(mainPage);
                        const noopState = await mainPage.evaluate(() => {
                            const w = window as any;
                            return {
                                overlayKind: w.fontManager
                                    ? w.fontManager.hasFusedPreviewOverlay
                                        ? 'staged'
                                        : 'empty'
                                    : null,
                                liveKerningKind:
                                    (
                                        w.glyphCanvas
                                            ?.liveKerningPreviewState ??
                                        w.glyphCanvas?._liveKerningPreview
                                    )?.kind ?? null
                            };
                        });
                        expect(
                            noopState.overlayKind,
                            'live kerning preview no-op revert cleared fusedPreviewOverlayState'
                        ).toBe('empty');
                        expect(
                            noopState.liveKerningKind,
                            'live kerning preview no-op revert returned liveKerningPreviewState to idle'
                        ).toBe('idle');
                        const noopCompiled =
                            await readCompiledOutlines(mainPage);
                        expect(noopCompiled.error).toBeUndefined();
                        expect(
                            JSON.stringify(noopCompiled.editing),
                            'live kerning preview no-op revert: editingFont matches fresh authoritative compile'
                        ).toBe(JSON.stringify(noopCompiled.fresh));
                        snapshot = await checkAll(
                            'after live kerning preview no-op revert',
                            { convergeTimeout: 90000 }
                        );

                        // Now preview +30 and commit: all 5 windows must
                        // converge with matching GPOS kerning in the binary.
                        await mainPage.evaluate((baseVal) => {
                            const w = window as any;
                            const canvas = w.glyphCanvas;
                            const station = (
                                w.currentFontModel?.stations ?? []
                            ).find((s: any) => s.id === 'M1');
                            const writeKey = 'M1:ltr:a:o';
                            const ctx = {
                                station,
                                selectedFirstKey: 'a',
                                selectedSecondKey: 'o',
                                isRTL: false,
                                selectedValue: baseVal
                            };
                            canvas.pushLiveKerningPreview(
                                writeKey,
                                baseVal + 30,
                                ctx,
                                { isDrag: true, focusCanvas: false }
                            );
                        }, initialAO);
                        await waitForEditingCompile(mainPage);
                        await mainPage.evaluate(async () => {
                            const w = window as any;
                            w.glyphCanvas.flushLiveKerningPreview();
                            await w.patchSyncEngine?.waitForPendingCloudCommits?.();
                        });
                        snapshot = await checkAll(
                            'after live kerning preview commit',
                            { convergeTimeout: 90000, expectChange: true }
                        );
                        expect(
                            snapshot.kerning.M1?.['a:o'],
                            'live kerning preview commit persisted a:o = initial + 30'
                        ).toBe(initialAO + 30);
                        step++;
                    }
                } finally {
                    await mainPage
                        .evaluate(() => {
                            (
                                window as any
                            ).glyphCanvas?.cancelLiveKerningPreview?.();
                        })
                        .catch(() => {});
                }
            }

            // ── Phase 4d-burst (FG-1): linked-window runInEditBurst + CloudSendHold merge + in-order flush + single-step undo ─
            // Exercises `runInEditBurst` on linked window L1 (3 rapid ticks on
            // unkeyed `beh-ar`/M1 width), verifying M holds the relayed burst
            // in `_cloudHold`, flushes it ahead of an unrelated own-window edit
            // on M (`l:a` kerning) as 1 merged glyph room update (not 3), and
            // reverts all 3 ticks in 1 canvas undo on L1 while preserving M's edit.
            {
                const burstGlyph = 'beh-ar';
                const beforeBehWidth = Number(
                    (snapshot.glyphs[burstGlyph] as any)?.M1?.width ?? 0
                );
                const flushGlyph = 'o';
                const beforeFlushWidth = Number(
                    (snapshot.glyphs[flushGlyph] as any)?.M1?.width ?? 0
                );
                record(
                    `edit burst (FG-1): L1 3-tick width burst on ${burstGlyph}/M1 (${beforeBehWidth} -> ${beforeBehWidth + 15}) + M ${flushGlyph}/M1 flush (${beforeFlushWidth} -> ${beforeFlushWidth + 7}) + 1-step undo`
                );
                await Promise.all([
                    waitForCloudLiveIdle(mainPage),
                    waitForCloudLiveIdle(linkedPage)
                ]);
                const behDocId = await mainPage.evaluate((glyphName) => {
                    return (
                        (
                            window as any
                        ).patchSyncEngine?.glyphDocumentIdForName?.(
                            glyphName
                        ) ?? null
                    );
                }, burstGlyph);
                expect(
                    behDocId,
                    `edit burst (FG-1): resolved glyph document id for ${burstGlyph}`
                ).toBeTruthy();
                const roomDocsForBurst = ['font-core', behDocId as string];
                const beforeRooms = await readRoomCounters(
                    mainPage,
                    roomDocsForBurst,
                    cachedMainRoomSession
                );

                // 1. L1 commits 3 rapid ticks inside one edit burst key.
                //    Ensure L1 is not focused on a different canvas glyph so
                //    `resolveCommitOriginatingDrawing` attributes the burst to
                //    `beh-ar/M1` via its paths rather than an unrelated active
                //    canvas glyph.
                await focusView(
                    linkedPage,
                    'ControlOrMeta+Shift+O',
                    'view-overview'
                );
                await linkedPage.evaluate(
                    ({ glyphName, baseWidth }) => {
                        const w = window as any;
                        const bridge = w.patchSyncEngine;
                        const font = w.currentFontModel;
                        const drawing = font
                            .findGlyph(glyphName)
                            .findDrawingById('M1');
                        const burstKey = `fuzz:width:${glyphName}:M1`;
                        for (const delta of [5, 10, 15]) {
                            bridge.runInEditBurst(burstKey, () => {
                                bridge.beginTransaction(
                                    'Fuzz edit burst width',
                                    null,
                                    {
                                        compileChangeSource: 'sidebearing',
                                        compileEditType: 'sidebearing'
                                    }
                                );
                                try {
                                    drawing.width = baseWidth + delta;
                                } finally {
                                    bridge.endTransaction();
                                }
                            });
                        }
                    },
                    { glyphName: burstGlyph, baseWidth: beforeBehWidth }
                );

                // 2. Wait for M to receive all 3 relayed ticks over BroadcastChannel
                //    while still holding them in `_cloudHold`.
                await expect
                    .poll(
                        () =>
                            mainPage.evaluate(
                                ({ glyphName, expectedWidth }) => {
                                    const w = window as any;
                                    const width = Number(
                                        w.currentFontModel
                                            ?.findGlyph?.(glyphName)
                                            ?.findDrawingById?.('M1')?.width ??
                                            NaN
                                    );
                                    const holdPending =
                                        w.patchSyncEngine?._cloudHold?.hasPending?.() ===
                                        true;
                                    return {
                                        matchedWidth: width === expectedWidth,
                                        holdPending
                                    };
                                },
                                {
                                    glyphName: burstGlyph,
                                    expectedWidth: beforeBehWidth + 15
                                }
                            ),
                        {
                            timeout: 5000,
                            intervals: [5, 10, 15, 25],
                            message:
                                'edit burst (FG-1): M received all 3 relayed burst ticks and held them in _cloudHold'
                        }
                    )
                    .toEqual({ matchedWidth: true, holdPending: true });

                // 3. M commits an unrelated non-burst edit on a different glyph
                //    (`o/M1` width +7), flushing L1's held burst ahead of M's
                //    edit in arrival order without shadowing L1's `beh-ar/M1`
                //    canvas undo stack.
                await mainPage.evaluate(
                    async ({ glyphName, nextWidth }) => {
                        const w = window as any;
                        const bridge = w.patchSyncEngine;
                        const drawing = w.currentFontModel
                            ?.findGlyph?.(glyphName)
                            ?.findDrawingById?.('M1');
                        bridge.beginTransaction(
                            'Fuzz burst flush glyph width',
                            null,
                            {
                                compileChangeSource: 'sidebearing',
                                compileEditType: 'sidebearing'
                            }
                        );
                        try {
                            drawing.width = nextWidth;
                        } finally {
                            bridge.endTransaction();
                        }
                        await bridge.waitForPendingCloudCommits?.();
                    },
                    { glyphName: flushGlyph, nextWidth: beforeFlushWidth + 7 }
                );

                snapshot = await checkAll(
                    'after linked 3-tick edit burst + M flush',
                    { convergeTimeout: 90000, expectChange: true }
                );
                expect(
                    Number((snapshot.glyphs[burstGlyph] as any)?.M1?.width),
                    `edit burst (FG-1): all 3 relayed burst ticks persisted on ${burstGlyph}/M1`
                ).toBe(beforeBehWidth + 15);
                expect(
                    Number((snapshot.glyphs[flushGlyph] as any)?.M1?.width),
                    `edit burst (FG-1): M unrelated ${flushGlyph}/M1 edit persisted after burst flush`
                ).toBe(beforeFlushWidth + 7);

                const afterRooms = await readRoomCounters(
                    mainPage,
                    roomDocsForBurst,
                    cachedMainRoomSession
                );
                const behUpdatesDelta =
                    (afterRooms[behDocId as string]?.updatesApplied ?? 0) -
                    (beforeRooms[behDocId as string]?.updatesApplied ?? 0);
                const coreUpdatesDelta =
                    (afterRooms['font-core']?.updatesApplied ?? 0) -
                    (beforeRooms['font-core']?.updatesApplied ?? 0);
                expect(
                    behUpdatesDelta,
                    `edit burst (FG-1): 3 relayed ${burstGlyph} burst ticks merged into 1 single room update`
                ).toBe(1);
                expect(
                    coreUpdatesDelta,
                    'edit burst (FG-1): font-core received at most 2 updates (1 merged relay revision + 1 M glyph revision, not 4)'
                ).toBeLessThanOrEqual(2);

                // 4. Single canvas undo on L1 reverts all 3 ticks in one step
                //    while preserving M's unrelated `o/M1` edit.
                const undoneBurst = await linkedPage.evaluate((glyphName) => {
                    const w = window as any;
                    return Boolean(
                        w.patchSyncEngine.undo(glyphName, 'M1', null, 'canvas')
                    );
                }, burstGlyph);
                expect(
                    undoneBurst,
                    'edit burst (FG-1): L1 single-step canvas undo succeeded'
                ).toBe(true);
                await mainPage.evaluate(async () => {
                    await (
                        window as any
                    ).patchSyncEngine?.waitForPendingCloudCommits?.();
                });
                snapshot = await checkAll(
                    'after single-step undo of 3-tick linked burst',
                    { convergeTimeout: 90000, expectChange: true }
                );
                expect(
                    Number((snapshot.glyphs[burstGlyph] as any)?.M1?.width),
                    `edit burst (FG-1): single undo reverted all 3 burst ticks on ${burstGlyph}/M1`
                ).toBe(beforeBehWidth);
                expect(
                    Number((snapshot.glyphs[flushGlyph] as any)?.M1?.width),
                    `edit burst (FG-1): M unrelated ${flushGlyph}/M1 edit stayed intact after L1 burst undo`
                ).toBe(beforeFlushWidth + 7);
                step++;
            }

            // ── Phase 5a (FG-1): real server-side room compaction (debug-compact) + offline WAL catch-up ─
            // Takes O2 offline with unsent WAL edits (unkeyed beh-ar/M1 width
            // + M1 kerning pair), commits a disjoint online edit on M (beh-ar
            // anchor across non-background drawings), triggers real server-side
            // compaction via `debug-compact` across font-core + glyph/layout
            // shards, waits for checkpoints to advance past M's pre-compact
            // writes, then brings O2 back online to replay its offline WAL
            // against the compacted room before Phase 5's freshPage opens from
            // compacted checkpoints.
            {
                const o2Page = windows[2].page;
                const compactGlyph = 'beh-ar';
                const compactSparseGlyph = `${FUZZ_NEW_GLYPH_PREFIX}compact_sparse`;
                const compactAnchorName = 'fuzz.compact';
                const compactRehAnchorName = 'fuzz.compact_reh';
                const compactKernPair = 'l:o';
                const beforeBehWidth = Number(
                    (snapshot.glyphs[compactGlyph] as any)?.M1?.width ?? 0
                );
                // Add a fresh scratch glyph on M right before compaction so O2
                // has zero local undo/redo history on it (Phase 4b-copies
                // touched every existing glyph on O2), guaranteeing clean
                // sparse eviction in FG-2.
                await applyFuzzEdit(mainPage, {
                    kind: 'glyph-add',
                    master: 'M1',
                    name: compactSparseGlyph
                });
                await converge('after adding fuzz.compact_sparse', 90000);
                const beforeRehWidth = await mainPage.evaluate((name) => {
                    const d = (window as any).currentFontModel
                        ?.findGlyph?.(name)
                        ?.findDrawingById?.('M1');
                    return Number(d?.width ?? 0);
                }, compactSparseGlyph);
                const beforeKernVal =
                    snapshot.kerning.M1?.[compactKernPair] ?? 0;
                const nextKernVal = beforeKernVal === -43 ? -53 : -43;
                record(
                    `server-side compaction (FG-1): O2 offline WAL edits (${compactGlyph}/M1 width ${beforeBehWidth} -> ${beforeBehWidth + 5}, ${compactKernPair}/M1 ${nextKernVal}) + M pre-compact anchor + debug-compact`
                );
                await Promise.all([
                    waitForCloudLiveIdle(mainPage),
                    waitForCloudLiveIdle(o2Page)
                ]);
                const { behDocId, rehDocId } = await mainPage.evaluate(
                    ({ behName, rehName }) => {
                        const bridge = (window as any).patchSyncEngine;
                        return {
                            behDocId:
                                bridge?.glyphDocumentIdForName?.(behName) ??
                                null,
                            rehDocId:
                                bridge?.glyphDocumentIdForName?.(rehName) ??
                                null
                        };
                    },
                    { behName: compactGlyph, rehName: compactSparseGlyph }
                );
                expect(
                    behDocId,
                    `server-side compaction (FG-1): resolved glyph document id for ${compactGlyph}`
                ).toBeTruthy();
                expect(
                    rehDocId,
                    `server-side compaction (FG-2): resolved glyph document id for ${compactSparseGlyph}`
                ).toBeTruthy();
                let targetRehLogId = 0;

                await ownerSecondContext.setOffline(true);
                try {
                    const o2Committed = await o2Page.evaluate(
                        ({ glyphName, nextWidth }) => {
                            const w = window as any;
                            const bridge = w.patchSyncEngine;
                            const drawing = w.currentFontModel
                                ?.findGlyph?.(glyphName)
                                ?.findDrawingById?.('M1');
                            if (!bridge || !drawing) {
                                return false;
                            }
                            bridge.beginTransaction(
                                'Fuzz pre-compact offline width',
                                null,
                                {
                                    compileChangeSource: 'keyboard-sidebearing',
                                    compileEditType: null
                                }
                            );
                            try {
                                drawing.width = nextWidth;
                            } finally {
                                bridge.endTransaction();
                                bridge._cloudHold?.flushAll?.();
                            }
                            return true;
                        },
                        {
                            glyphName: compactGlyph,
                            nextWidth: beforeBehWidth + 5
                        }
                    );
                    expect(
                        o2Committed,
                        `server-side compaction (FG-1): O2 committed offline ${compactGlyph}/M1 width edit`
                    ).toBe(true);
                    await applyFuzzEdit(
                        o2Page,
                        {
                            kind: 'kern',
                            master: 'M1',
                            pair: compactKernPair,
                            value: nextKernVal
                        },
                        { awaitCloud: false }
                    );
                    await expect
                        .poll(
                            () =>
                                o2Page.evaluate(() => {
                                    const wal = (window as any).cloudPlugin
                                        ?._liveSession?._wal;
                                    if (!wal) {
                                        return false;
                                    }
                                    return (
                                        (wal._unpersisted?.size ?? 0) === 0 &&
                                        (wal._activeDbOps ?? 0) === 0 &&
                                        (wal.pendingCount ?? 0) > 0
                                    );
                                }),
                            {
                                timeout: 15000,
                                intervals: [20, 40, 80, 150],
                                message:
                                    'server-side compaction (FG-1): O2 offline edits persisted to IndexedDB WAL'
                            }
                        )
                        .toBe(true);

                    // M commits disjoint online edits on beh-ar and reh-ar
                    // (adding interpolation-compatible anchors across all
                    // non-background drawings), ensuring font-core, beh-ar,
                    // and reh-ar all have dirty rows immediately prior to
                    // debug-compact.
                    const mainCommitted = await mainPage.evaluate(
                        ({
                            glyphName,
                            anchorName,
                            sparseGlyphName,
                            sparseAnchorName
                        }) => {
                            const w = window as any;
                            const bridge = w.patchSyncEngine;
                            const behGlyph =
                                w.currentFontModel?.findGlyph?.(glyphName);
                            const rehGlyph =
                                w.currentFontModel?.findGlyph?.(
                                    sparseGlyphName
                                );
                            if (!bridge || !behGlyph || !rehGlyph) {
                                return false;
                            }
                            const upsertAnchor = (
                                glyph: any,
                                name: string,
                                x: number,
                                y: number
                            ) => {
                                for (const d of glyph.drawings ?? []) {
                                    if (d.isBackground) {
                                        continue;
                                    }
                                    const existing = (d.anchors ?? []).find(
                                        (a: any) => a.name === name
                                    );
                                    if (existing) {
                                        existing.x = x;
                                        existing.y = y;
                                    } else {
                                        d.addAnchor(x, y, name);
                                    }
                                }
                            };
                            bridge.beginTransaction(
                                'Fuzz pre-compact anchor add',
                                null,
                                {
                                    compileChangeSource: 'outline-edit',
                                    compileEditType: null
                                }
                            );
                            try {
                                upsertAnchor(behGlyph, anchorName, 115, 225);
                                upsertAnchor(
                                    rehGlyph,
                                    sparseAnchorName,
                                    125,
                                    235
                                );
                            } finally {
                                bridge.endTransaction();
                            }
                            return true;
                        },
                        {
                            glyphName: compactGlyph,
                            anchorName: compactAnchorName,
                            sparseGlyphName: compactSparseGlyph,
                            sparseAnchorName: compactRehAnchorName
                        }
                    );
                    expect(
                        mainCommitted,
                        `server-side compaction (FG-1/FG-2): M committed pre-compact anchors on ${compactGlyph} and ${compactSparseGlyph}`
                    ).toBe(true);
                    await waitForCloudLiveIdle(mainPage, 120000);

                    const preCompactCounters = await readRoomCounters(
                        mainPage,
                        ['font-core', behDocId as string, rehDocId as string],
                        cachedMainRoomSession
                    );
                    const targetCoreLogId =
                        preCompactCounters['font-core']?.lastLogId ?? 0;
                    const targetBehLogId =
                        preCompactCounters[behDocId as string]?.lastLogId ?? 0;
                    targetRehLogId =
                        preCompactCounters[rehDocId as string]?.lastLogId ?? 0;
                    expect(
                        targetCoreLogId,
                        'server-side compaction (FG-1): font-core has committed pre-compact writes'
                    ).toBeGreaterThan(0);
                    expect(
                        targetBehLogId,
                        `server-side compaction (FG-1): ${compactGlyph} shard has committed pre-compact writes`
                    ).toBeGreaterThan(0);
                    expect(
                        targetRehLogId,
                        `server-side compaction (FG-2): ${compactSparseGlyph} shard has committed pre-compact writes`
                    ).toBeGreaterThan(0);

                    const compacted = await requestDebugRoomControl(
                        mainPage,
                        assetId,
                        { action: 'debug-compact' }
                    );
                    expect(
                        compacted.status,
                        `server-side compaction (FG-1): debug-compact status (${JSON.stringify(compacted.payload)})`
                    ).toBe(200);
                    expect(
                        compacted.payload.ok,
                        `server-side compaction (FG-1): debug-compact ok (${JSON.stringify(compacted.payload)})`
                    ).toBe(true);
                    expect(
                        compacted.payload.distinctWorkerTokens,
                        `server-side compaction (FG-1): distinct worker tokens (${JSON.stringify(compacted.payload)})`
                    ).toBe(true);

                    // `debug-compact` runs `_requestExternalCompaction` via
                    // `ctx.waitUntil`; poll font-core, beh-ar, and reh-ar
                    // shards until their checkpoints advance past M's
                    // pre-compact log IDs (re-triggering `debug-compact` once
                    // if an earlier background alarm compaction was in flight).
                    let compactPollAttempts = 0;
                    let retriggeredCompact = false;
                    await expect
                        .poll(
                            async () => {
                                compactPollAttempts += 1;
                                const counters = await readRoomCounters(
                                    mainPage,
                                    [
                                        'font-core',
                                        behDocId as string,
                                        rehDocId as string
                                    ],
                                    cachedMainRoomSession
                                );
                                const coreCkpt =
                                    counters['font-core']
                                        ?.lastCheckpointLogId ?? 0;
                                const behCkpt =
                                    counters[behDocId as string]
                                        ?.lastCheckpointLogId ?? 0;
                                const rehCkpt =
                                    counters[rehDocId as string]
                                        ?.lastCheckpointLogId ?? 0;
                                const done =
                                    coreCkpt >= targetCoreLogId &&
                                    behCkpt >= targetBehLogId &&
                                    rehCkpt >= targetRehLogId;
                                if (
                                    !done &&
                                    !retriggeredCompact &&
                                    compactPollAttempts >= 4
                                ) {
                                    retriggeredCompact = true;
                                    await requestDebugRoomControl(
                                        mainPage,
                                        assetId,
                                        { action: 'debug-compact' }
                                    ).catch(() => {});
                                }
                                return {
                                    coreCompacted: coreCkpt >= targetCoreLogId,
                                    behCompacted: behCkpt >= targetBehLogId,
                                    rehCompacted: rehCkpt >= targetRehLogId
                                };
                            },
                            {
                                timeout: 60000,
                                intervals: [100, 200, 400, 800],
                                message:
                                    'server-side compaction (FG-1/FG-2): font-core, beh-ar, and reh-ar checkpoints advanced past pre-compact log IDs'
                            }
                        )
                        .toEqual({
                            coreCompacted: true,
                            behCompacted: true,
                            rehCompacted: true
                        });
                } finally {
                    await ownerSecondContext.setOffline(false);
                }

                await o2Page.waitForFunction(
                    () =>
                        (window as any).cloudPlugin?.connectionStatus ===
                        'connected',
                    null,
                    { timeout: 90000 }
                );
                await waitForCloudLiveIdle(o2Page, 120000);
                snapshot = await checkAll(
                    'after server-side compaction + O2 offline WAL catch-up',
                    { convergeTimeout: 180000 }
                );
                expect(
                    Number(
                        (snapshot.glyphs[compactGlyph] as any)?.M1?.width ?? NaN
                    ),
                    `server-side compaction (FG-1): O2 offline ${compactGlyph}/M1 width edit survived compaction`
                ).toBe(beforeBehWidth + 5);
                expect(
                    snapshot.kerning.M1?.[compactKernPair],
                    `server-side compaction (FG-1): O2 offline ${compactKernPair}/M1 kerning edit survived compaction`
                ).toBe(nextKernVal);
                const compactAnchor = (
                    ((snapshot.glyphs[compactGlyph] as any)?.M1?.anchors ??
                        []) as Array<[string, number, number]>
                ).find((a) => a[0] === compactAnchorName);
                expect(
                    compactAnchor,
                    `server-side compaction (FG-1): M pre-compact ${compactAnchorName} anchor survived compaction`
                ).toEqual([compactAnchorName, 115, 225]);

                // FG-2 (Cycle 86): sparse eviction + post-compaction remote
                // edit + on-demand /pack|/state hydration across the real R2
                // checkpoint boundary on O2.
                record(
                    `server-side compaction (FG-2): O2 evicts compacted ${compactSparseGlyph}, M commits post-compact +4 width, O2 hydrates on demand`
                );
                let compactedHydrationHttp200 = 0;
                const encodedRehDocId = encodeURIComponent(rehDocId as string);
                const onO2HydrationResponse = (res: any) => {
                    const url = String(res.url?.() ?? '');
                    if (
                        res.status?.() === 200 &&
                        (url.includes('/pack') ||
                            (url.includes('/state') &&
                                (url.includes(rehDocId as string) ||
                                    url.includes(encodedRehDocId))))
                    ) {
                        compactedHydrationHttp200 += 1;
                    }
                };
                o2Page.on('response', onO2HydrationResponse);
                try {
                    await expect
                        .poll(
                            () =>
                                o2Page.evaluate(() => {
                                    const cp = (window as any).cloudPlugin;
                                    return {
                                        closure:
                                            cp?._residentClosureState?.kind ??
                                            'idle',
                                        overview:
                                            cp?._overviewHydrationState?.kind ??
                                            'idle'
                                    };
                                }),
                            {
                                timeout: 15000,
                                intervals: [25, 50, 100, 200],
                                message:
                                    'server-side compaction (FG-2): O2 background hydration idle before sparse eviction'
                            }
                        )
                        .toEqual({ closure: 'idle', overview: 'idle' });

                    await openFuzzGlyph(o2Page, 'l', FUZZ_STATIONS[0].id);
                    const evictedCompact = await o2Page.evaluate(
                        async ({ targetDocId }) => {
                            const w = window as any;
                            const editor = w.glyphCanvas?.textRunEditor;
                            if (editor) {
                                editor.setTextBuffer?.('lnm');
                                await editor.shapeText?.(true);
                                await editor.selectGlyphByIndex?.(0, true);
                            }
                            w.fontManager?.notifyActiveEditorGlyphRoom?.();
                            const bridge = w.patchSyncEngine;
                            const keepIds = ['.notdef', 'l', 'n', 'm']
                                .map((name) =>
                                    bridge
                                        ?.glyphDocumentIdForName?.(name)
                                        ?.replace(/^glyph:/, '')
                                )
                                .filter(Boolean);
                            bridge?.beginSparseWorkingSet?.(keepIds);
                            bridge?.unloadCleanGlyphDocuments?.(keepIds);
                            return {
                                sparse:
                                    bridge?.hasSparseWorkingSet?.() === true,
                                rehResident:
                                    bridge?.hasResidentGlyphDocument?.(
                                        targetDocId
                                    ) === true
                            };
                        },
                        { targetDocId: rehDocId as string }
                    );
                    expect(
                        evictedCompact,
                        `server-side compaction (FG-2): O2 entered sparse mode and evicted compacted ${compactSparseGlyph}`
                    ).toEqual({ sparse: true, rehResident: false });

                    const mainPostCompactEdit = await mainPage.evaluate(
                        ({ glyphName, nextWidth }) => {
                            const w = window as any;
                            const bridge = w.patchSyncEngine;
                            const drawing = w.currentFontModel
                                ?.findGlyph?.(glyphName)
                                ?.findDrawingById?.('M1');
                            if (!bridge || !drawing) {
                                return false;
                            }
                            bridge.beginTransaction(
                                'Fuzz post-compact sparse edit',
                                null,
                                {
                                    compileChangeSource: 'keyboard-sidebearing',
                                    compileEditType: null
                                }
                            );
                            try {
                                drawing.width = nextWidth;
                            } finally {
                                bridge.endTransaction();
                            }
                            return true;
                        },
                        {
                            glyphName: compactSparseGlyph,
                            nextWidth: beforeRehWidth + 4
                        }
                    );
                    expect(
                        mainPostCompactEdit,
                        `server-side compaction (FG-2): M committed post-compact +4 width on ${compactSparseGlyph}/M1`
                    ).toBe(true);
                    await waitForCloudLiveIdle(mainPage, 60000);

                    const postCompactCounters = await readRoomCounters(
                        mainPage,
                        [rehDocId as string],
                        cachedMainRoomSession
                    );
                    const rehCounter = postCompactCounters[rehDocId as string];
                    expect(
                        rehCounter?.lastCheckpointLogId ?? 0,
                        `server-side compaction (FG-2): ${compactSparseGlyph} retains compacted R2 checkpoint`
                    ).toBeGreaterThanOrEqual(targetRehLogId);
                    expect(
                        rehCounter?.lastLogId ?? 0,
                        `server-side compaction (FG-2): ${compactSparseGlyph} has post-compaction live tail past checkpoint`
                    ).toBeGreaterThan(rehCounter?.lastCheckpointLogId ?? 0);

                    compactedHydrationHttp200 = 0;
                    const rehydratedCompact = await o2Page.evaluate(
                        async ({ glyphName, targetDocId, anchorName }) => {
                            const w = window as any;
                            await w.fontManager.ensureSparseHydrationForCompile(
                                '',
                                [glyphName]
                            );
                            const bridge = w.patchSyncEngine;
                            const drawing = w.currentFontModel
                                ?.findGlyph?.(glyphName)
                                ?.findDrawingById?.('M1');
                            const anchor = (drawing?.anchors ?? []).find(
                                (a: any) => a.name === anchorName
                            );
                            return {
                                resident:
                                    bridge?.hasResidentGlyphDocument?.(
                                        targetDocId
                                    ) === true,
                                width: Number(drawing?.width ?? NaN),
                                anchor: anchor
                                    ? [
                                          String(anchor.name),
                                          Number(anchor.x),
                                          Number(anchor.y)
                                      ]
                                    : null
                            };
                        },
                        {
                            glyphName: compactSparseGlyph,
                            targetDocId: rehDocId as string,
                            anchorName: compactRehAnchorName
                        }
                    );
                    expect(
                        compactedHydrationHttp200,
                        `server-side compaction (FG-2): O2 on-demand hydration issued HTTP 200 /pack or /state for compacted ${compactSparseGlyph}`
                    ).toBeGreaterThanOrEqual(1);
                    expect(
                        rehydratedCompact,
                        `server-side compaction (FG-2): O2 hydrated ${compactSparseGlyph} across R2 checkpoint + post-compact tail`
                    ).toEqual({
                        resident: true,
                        width: beforeRehWidth + 4,
                        anchor: [compactRehAnchorName, 125, 235]
                    });
                } finally {
                    o2Page.off('response', onO2HydrationResponse);
                    await o2Page
                        .evaluate(() => {
                            (
                                window as any
                            ).patchSyncEngine?.setSparseResidency?.(false);
                        })
                        .catch(() => {});
                    await loadCatalogGlyphs(o2Page).catch(() => {});
                    await openFuzzGlyph(o2Page, 'a', FUZZ_STATIONS[0].id).catch(
                        () => {}
                    );
                }
                snapshot = await checkAll(
                    'after compacted sparse on-demand hydration',
                    { convergeTimeout: 180000 }
                );
                expect(
                    Number(
                        (snapshot.glyphs[compactSparseGlyph] as any)?.M1
                            ?.width ?? NaN
                    ),
                    `server-side compaction (FG-2): post-compact ${compactSparseGlyph}/M1 width converged across all 5 windows`
                ).toBe(beforeRehWidth + 4);
                const compactRehAnchor = (
                    ((snapshot.glyphs[compactSparseGlyph] as any)?.M1
                        ?.anchors ?? []) as Array<[string, number, number]>
                ).find((a) => a[0] === compactRehAnchorName);
                expect(
                    compactRehAnchor,
                    `server-side compaction (FG-2): pre-compact ${compactRehAnchorName} anchor converged across all 5 windows`
                ).toEqual([compactRehAnchorName, 125, 235]);
                await mainPage.evaluate(async (name) => {
                    const w = window as any;
                    if (w.currentFontModel?.findGlyph?.(name)) {
                        w.currentFontModel.deleteGlyphs([name]);
                        await w.patchSyncEngine?.waitForPendingCloudCommits?.();
                    }
                }, compactSparseGlyph);
                snapshot = await checkAll(
                    'after deleting fuzz.compact_sparse',
                    { convergeTimeout: 120000 }
                );
                step++;
            }

            // ── Phase 5: the cloud kept it all ───────────────────────────
            // FG-1 (Cycle 82): abort the first POST /room-token on freshContext
            // so initial cloudPlugin.openAsset() exercises _scheduleOpenRetry()
            // (opening → retry-scheduled → retrying → idle) end-to-end against
            // the compacted room before verifying full Phase 5 parity.
            const freshContext = await newContext(ownerSession);
            let abortedRoomTokenCount = 0;
            const roomTokenAbortRoute = async (route: any) => {
                try {
                    if (
                        route.request().method() === 'POST' &&
                        abortedRoomTokenCount === 0
                    ) {
                        abortedRoomTokenCount += 1;
                        await route.abort('failed');
                        return;
                    }
                    await route.fallback();
                } catch (err) {
                    const msg =
                        err instanceof Error ? err.message : String(err);
                    if (
                        !/Route is already handled|Target page, context or browser has been closed|Request is already handled/i.test(
                            msg
                        )
                    ) {
                        throw err;
                    }
                }
            };
            await freshContext.route(
                '**/api/cloud/assets/*/room-token',
                roomTokenAbortRoute
            );
            let freshPage: Page;
            let freshErrors: string[];
            try {
                ({ page: freshPage, errors: freshErrors } =
                    await openCloudWindow(freshContext, editorHref));
            } finally {
                await freshContext
                    .unroute(
                        '**/api/cloud/assets/*/room-token',
                        roomTokenAbortRoute
                    )
                    .catch(() => {});
            }
            expect(
                abortedRoomTokenCount,
                'Phase 5 (FG-1): first /room-token request was aborted to trigger _scheduleOpenRetry'
            ).toBe(1);
            await expect
                .poll(
                    () =>
                        freshPage.evaluate(
                            () =>
                                (window as any).cloudPlugin?._openAssetState
                                    ?.kind ?? null
                        ),
                    {
                        timeout: 15000,
                        intervals: [25, 50, 75, 100, 150],
                        message:
                            'Phase 5 (FG-1): freshPage openAsset state settled to idle after _scheduleOpenRetry recovery'
                    }
                )
                .toBe('idle');
            trafficNames.set(freshPage, 'fresh');
            await openEditor(freshPage);
            await loadCatalogGlyphs(freshPage);
            await expect
                .poll(async () => flatten(await readFuzzSnapshot(freshPage)), {
                    timeout: 90000,
                    message: 'a new owner window loads what the windows show'
                })
                .toEqual(flatten(snapshot));
            const freshCompiled = await readCompiledOutlines(freshPage);
            expect(freshCompiled.error).toBeUndefined();
            expect(freshCompiled.editing).toEqual(freshCompiled.fresh);
            await expect
                .poll(
                    async () => {
                        const res = await collectBinaryFacts(freshPage, {
                            skipBinary: true,
                            onlyStateMachines: { expectLinked: false }
                        });
                        return res.stateMachineIssues ?? [];
                    },
                    {
                        timeout: 15000,
                        intervals: [25, 50, 75, 100, 150],
                        message:
                            'Phase 5 (FG-1): freshPage explicit state machines settled cleanly after _scheduleOpenRetry recovery'
                    }
                )
                .toEqual([]);
            const mainCompiled = await readCompiledOutlines(mainPage);
            expect(
                JSON.stringify(freshCompiled.editing),
                'a new window compiles the same font'
            ).toBe(JSON.stringify(mainCompiled.editing));
            // Verify full binary export compile path produces valid SFNT
            // matching M's editing compile outlines.
            const exportCheck = await mainPage.evaluate(
                async ({ text, location }) => {
                    const w = window as any;
                    const documents =
                        w.fontManager.buildWorkerSeedDocumentSet();
                    await w.fullFontCompilation.seedWorkerDocumentSet(
                        documents
                    );
                    w.fullFontCompilation.setCompileFeatureOverlay('');
                    const compiled = await w.fullFontCompilation.compileCached(
                        'user',
                        'fuzz-export.ttf'
                    );
                    const bytes = new Uint8Array(compiled.result);
                    const view = new DataView(
                        bytes.buffer,
                        bytes.byteOffset,
                        bytes.byteLength
                    );
                    const sfntVersion =
                        bytes.byteLength >= 4 ? view.getUint32(0, false) : 0;
                    const hb = w.glyphCanvas?.textRunEditor?.hb;
                    const blob = hb.createBlob(new Uint8Array(bytes));
                    const face = hb.createFace(blob, 0);
                    const font = hb.createFont(face);
                    const buf = hb.createBuffer();
                    let outlines: Array<{ path: string; advance: number }> = [];
                    try {
                        font.setVariations?.(location);
                        buf.addText(text);
                        buf.guessSegmentProperties();
                        hb.shape(font, buf);
                        outlines = buf.json().map((g: any) => ({
                            path: String(font.glyphToPath(g.g)),
                            advance: Math.round(Number(g.ax))
                        }));
                    } finally {
                        buf.destroy();
                        font.destroy();
                        face.destroy();
                        blob.destroy();
                    }
                    return {
                        byteLength: bytes.byteLength,
                        validSfnt:
                            sfntVersion === 0x00010000 ||
                            sfntVersion === 0x4f54544f ||
                            sfntVersion === 0x74727565,
                        outlines
                    };
                },
                { text: FUZZ_TEXT, location: FUZZ_COMPARE_LOCATION }
            );
            expect(
                exportCheck.validSfnt && exportCheck.byteLength > 0,
                'binary export: valid non-empty SFNT compiled'
            ).toBe(true);
            expect(
                JSON.stringify(exportCheck.outlines),
                'binary export: exported TTF outlines match M editing compile'
            ).toBe(JSON.stringify(mainCompiled.editing));
            // Verify normalized `.babelfont` serialization parity between M
            // and the freshly opened cloud window.
            const readNormalizedBabelfont = async (page: Page) =>
                page.evaluate(() => {
                    const raw = JSON.parse(
                        (window as any).currentFontModel.toJSONString()
                    );
                    delete raw.date;
                    if (raw.format_specific) {
                        delete raw.format_specific['com.counterpunch.cloud'];
                        delete raw.format_specific[
                            'org.context.fonteditor.display_string'
                        ];
                        if (Object.keys(raw.format_specific).length === 0) {
                            delete raw.format_specific;
                        }
                    }
                    const canonicalize = (value: unknown): unknown => {
                        if (Array.isArray(value)) {
                            return value.map(canonicalize);
                        }
                        if (value && typeof value === 'object') {
                            return Object.fromEntries(
                                Object.entries(value as Record<string, unknown>)
                                    .filter(([, v]) => v !== undefined)
                                    .sort(([a], [b]) => a.localeCompare(b))
                                    .map(([k, v]) => [k, canonicalize(v)])
                            );
                        }
                        return value;
                    };
                    for (const station of raw.masters ?? []) {
                        if (Array.isArray(station.guides)) {
                            station.guides = station.guides
                                .map(canonicalize)
                                .sort((a: any, b: any) =>
                                    JSON.stringify(a).localeCompare(
                                        JSON.stringify(b)
                                    )
                                );
                        }
                    }
                    for (const side of [
                        'first_kern_groups',
                        'second_kern_groups'
                    ] as const) {
                        if (raw[side]) {
                            for (const [k, v] of Object.entries(raw[side])) {
                                if (Array.isArray(v)) {
                                    raw[side][k] = [...v].sort();
                                }
                            }
                        }
                    }
                    if (Array.isArray(raw.glyphs)) {
                        raw.glyphs.sort((a: any, b: any) =>
                            String(a.name).localeCompare(String(b.name))
                        );
                        for (const glyph of raw.glyphs) {
                            if (Array.isArray(glyph.codepoints)) {
                                glyph.codepoints.sort(
                                    (a: number, b: number) => a - b
                                );
                            }
                            if (Array.isArray(glyph.layers)) {
                                glyph.layers.sort((a: any, b: any) =>
                                    String(a.id).localeCompare(String(b.id))
                                );
                                for (const layer of glyph.layers) {
                                    if (Array.isArray(layer.anchors)) {
                                        layer.anchors = layer.anchors
                                            .map(canonicalize)
                                            .sort((a: any, b: any) =>
                                                String(a.name).localeCompare(
                                                    String(b.name)
                                                )
                                            );
                                    }
                                    if (Array.isArray(layer.guides)) {
                                        layer.guides = layer.guides
                                            .map(canonicalize)
                                            .sort((a: any, b: any) =>
                                                JSON.stringify(a).localeCompare(
                                                    JSON.stringify(b)
                                                )
                                            );
                                    }
                                }
                            }
                        }
                    }
                    return canonicalize(raw);
                });
            const [mainBabelfont, freshBabelfont] = await Promise.all([
                readNormalizedBabelfont(mainPage),
                readNormalizedBabelfont(freshPage)
            ]);
            expect(
                freshBabelfont,
                '.babelfont export: fresh window toJSONString() matches M'
            ).toEqual(mainBabelfont);
            expect(freshErrors).toEqual([]);
            record(`done: ${items.length} edits, seed ${SEED}`);
        } catch (error) {
            failed = true;
            console.log(
                `[fuzz] FAILED with seed ${SEED}. Steps:\n${log.join('\n')}`
            );
            for (const [page, lines] of consoleTails) {
                const name =
                    [...trafficNames].find(
                        ([candidate]) => candidate === page
                    )?.[1] ?? '?';
                console.log(
                    `[fuzz] console of ${name}:\n  ${lines.slice(-15).join('\n  ')}`
                );
            }
            // Each window's trace: the events that touched the glyphs the
            // error names in the log, all of it as an attachment (the
            // nightly uploads test-results).
            const message = error instanceof Error ? error.message : '';
            const words = new Set(message.split(/[^\w.]+/));
            const focus = FUZZ_GLYPHS.filter((name) => words.has(name));
            for (const [page, name] of trafficNames) {
                let entries: Awaited<
                    ReturnType<typeof readCollabTrace>
                > | null = null;
                try {
                    entries = await Promise.race([
                        readCollabTrace(page),
                        new Promise<null>((resolve) =>
                            setTimeout(() => resolve(null), 10_000)
                        )
                    ]);
                } catch {
                    entries = null;
                }
                if (entries === null) {
                    console.log(
                        `[fuzz] trace of ${name} timed out after 10s (renderer wedged)`
                    );
                    continue;
                }
                console.log(
                    `[fuzz] trace of ${name}${focus.length ? ` for ${focus.join(', ')}` : ''} (${entries.length} events):\n  ${formatCollabTrace(entries, focus).join('\n  ')}`
                );
                const tracePath = test
                    .info()
                    .outputPath(`collab-trace-${name}.json`);
                fs.writeFileSync(tracePath, JSON.stringify(entries, null, 1));
                await test
                    .info()
                    .attach(`collab-trace-${name}.json`, {
                        path: tracePath,
                        contentType: 'application/json'
                    })
                    .catch(() => {});
            }
            if (preCloseO2Trace?.length) {
                console.log(
                    `[fuzz] pre-close trace of O2 (last 30 of ${preCloseO2Trace.length} events):\n  ${formatCollabTrace(preCloseO2Trace.slice(-30), []).join('\n  ')}`
                );
            }
            fs.writeFileSync(
                test.info().outputPath('fuzz-steps.txt'),
                `seed ${SEED}\n${log.join('\n')}\n`
            );
            throw error;
        } finally {
            for (const context of contexts) {
                await context.close().catch(() => {});
            }
            // Deletes both accounts, the font, every glyph and every room.
            // A failed cleanup fails a passing run; after a failure it must
            // not hide the original error.
            try {
                await cleanupCloudCollabUsers(request, [
                    emails.owner,
                    emails.invitee
                ]);
            } catch (cleanupError) {
                console.log(`[fuzz] cleanup failed: ${cleanupError}`);
                if (!failed) throw cleanupError;
            }
        }
    });
});
