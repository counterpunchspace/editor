/**
 * What editing costs on the real cloud. People edit fonts on staging at the
 * pace of the pricing page’s profiles; `scripts/cloud-costs-report.mjs` then
 * reads from Cloudflare what it billed for the rooms of exactly these fonts.
 *
 * Run with CLOUD_COLLAB_COSTS=1 and `--project=cloud-collab-costs`. It writes
 * `test-results/cloud-costs-run.json`, which the report script reads.
 *
 * Six fonts in one window of time, so all of them see the same Cloudflare:
 *   light, heavy                  one person edits
 *   light-watched, heavy-watched  a second window has the font open
 *   connected                     the font is open and nobody edits
 *   opened                        opened and closed again a few times
 */
import fs from 'node:fs';
import path from 'node:path';
import { type Browser, type Page } from '@playwright/test';
import { test, expect } from './fixtures';
import {
    openMemoryFont,
    waitForCanvasReady,
    waitForOpenSessionReady
} from './helpers/snapshot-helper';
import { waitForBridgeReady } from './helpers/change-bridge-cross-window';
import {
    attachCloudCollabCookies,
    bootstrapCloudCollabSession,
    cleanupCloudCollabUsers,
    LOCAL_EDITOR_ORIGIN,
    type CloudCollabUserSession
} from './helpers/cloud-collab-session';
import {
    CLOUD_TEST_FONT,
    CLOUD_TEST_FONT_URL,
    collectPageErrors,
    editorHrefWithTestMode,
    gotoEditorPage,
    saveCurrentFontToCloud,
    waitForCloudLiveIdle
} from './helpers/cloud-collab-e2e';
import { WorkerRequestCounter } from './helpers/worker-request-counter';

const MINUTE = 60_000;
// Shorter values only check that the spec works; the report refuses them.
const EDIT_MINUTES = Number(process.env.CLOUD_COSTS_EDIT_MINUTES || 10);
/** A glyph compacts ten minutes after its first row that is not compacted. */
const SETTLE_MINUTES = Number(process.env.CLOUD_COSTS_SETTLE_MINUTES || 12);
/** Someone draws a glyph for a while and then goes on to the next. */
const EDITS_PER_GLYPH_VISIT = 25;
const OPENS = 3;

const EDITED = [
    { id: 'light', editsPerHour: 400, watchers: 0 },
    { id: 'heavy', editsPerHour: 1500, watchers: 0 },
    { id: 'light-watched', editsPerHour: 400, watchers: 1 },
    { id: 'heavy-watched', editsPerHour: 1500, watchers: 1 }
];

type Kind = 'outline' | 'width' | 'kerning' | 'undo' | 'redo';
/** Of 20 edits: mostly points, now and then the rest. */
const KINDS: Kind[] = Array.from({ length: 20 }, (_, i) => {
    if (i === 6 || i === 13) return 'width';
    if (i === 9) return 'kerning';
    if (i === 16) return 'undo';
    if (i === 17) return 'redo';
    return 'outline';
});

const sleepUntil = (time: number) =>
    new Promise((resolve) =>
        setTimeout(resolve, Math.max(0, time - Date.now()))
    );
const nextMinute = (time: number) => Math.ceil(time / MINUTE) * MINUTE;

/** One edit as a person makes it. Returns whether the font changed. */
async function edit(page: Page, i: number): Promise<boolean> {
    return page.evaluate(
        ({ kind, visit, step }) => {
            const w = window as any;
            const engine = w.patchSyncEngine;
            if (kind === 'undo') return Boolean(engine.undo());
            if (kind === 'redo') return Boolean(engine.redo());
            const font = w.currentFontModel;
            const glyphs = font.glyphs.filter(
                (glyph: any) =>
                    glyph.name !== '.notdef' &&
                    glyph.drawings?.[0]?.paths?.[0]?.nodes?.length
            );
            const glyph = glyphs[visit % glyphs.length];
            const drawing = glyph.drawings[0];
            const change = (label: string, source: string, run: () => void) => {
                engine.beginTransaction(label, null, {
                    compileChangeSource: source,
                    compileEditType:
                        source === 'keyboard-outline' ? 'outline' : null
                });
                try {
                    run();
                } finally {
                    engine.endTransaction();
                }
            };
            if (kind === 'kerning') {
                const station = font.stations[0];
                const other = glyphs[(visit + 1) % glyphs.length];
                change('cost kerning', 'kerning', () => {
                    station.kerning = {
                        ...(station.kerning ?? {}),
                        [`${glyph.name}:${other.name}`]: -10 - step
                    };
                });
            } else if (kind === 'width') {
                change('cost width', 'metrics', () => {
                    drawing.width = Number(drawing.width) + 1;
                });
            } else {
                const { nodes } = drawing.paths[0];
                const node = nodes[step % nodes.length];
                change('cost outline', 'keyboard-outline', () => {
                    node.x = Number(node.x) + (step % 2 ? 3 : -2);
                });
            }
            return true;
        },
        {
            kind: KINDS[i % KINDS.length]!,
            visit: Math.floor(i / EDITS_PER_GLYPH_VISIT),
            step: i
        }
    );
}

async function openCloudFont(page: Page, assetId: string): Promise<void> {
    await gotoEditorPage(
        page,
        editorHrefWithTestMode(
            `${LOCAL_EDITOR_ORIGIN}/?file=cloud:///${encodeURIComponent(assetId)}`
        )
    );
    await waitForCanvasReady(page);
    await waitForOpenSessionReady(page, assetId);
    await waitForBridgeReady(page);
    await waitForCloudLiveIdle(page);
}

test('people edit, watch, open and idle on fonts of their own', async ({
    browser,
    request
}) => {
    const runId = `cost-${Date.now().toString(36)}`;
    const emails: string[] = [];
    const errors: Array<[string, string[]]> = [];

    const newWindow = async (
        owner: Browser,
        name: string,
        session: CloudCollabUserSession
    ) => {
        const context = await owner.newContext();
        await attachCloudCollabCookies(context, session);
        const page = await context.newPage();
        errors.push([name, await collectPageErrors(page)]);
        return page;
    };
    const newFont = async (id: string) => {
        const email = `e2e-${runId}-${id}@counterpunch.test`;
        emails.push(email);
        const session = await bootstrapCloudCollabSession(
            request,
            email,
            'owner'
        );
        const page = await newWindow(browser, id, session);
        await page.goto(CLOUD_TEST_FONT_URL);
        await waitForCanvasReady(page);
        await openMemoryFont(page, CLOUD_TEST_FONT);
        await waitForOpenSessionReady(page, CLOUD_TEST_FONT);
        await waitForBridgeReady(page);
        const assetId = await saveCurrentFontToCloud(page, `${id}-${runId}`);
        await waitForCloudLiveIdle(page);
        return {
            id,
            page,
            session,
            assetId,
            requests: new WorkerRequestCounter()
        };
    };

    try {
        // One after the other: the runner has few cores.
        const edited = [];
        for (const scenario of EDITED) {
            const font = await newFont(scenario.id);
            const watchers: Page[] = [];
            for (let n = 0; n < scenario.watchers; n += 1) {
                const page = await newWindow(
                    browser,
                    `${scenario.id} watcher`,
                    font.session
                );
                await openCloudFont(page, font.assetId);
                watchers.push(page);
            }
            edited.push({
                ...scenario,
                ...font,
                watcherPages: watchers,
                edits: 0
            });
        }
        const connected = await newFont('connected');
        const opened = await newFont('opened');
        await opened.page.context().close();

        // Saving and opening belong to an earlier minute than the editing.
        const from = nextMinute(Date.now() + 2 * MINUTE);
        await sleepUntil(from);
        for (const font of edited) {
            for (const page of [font.page, ...font.watcherPages]) {
                await font.requests.watch(page);
            }
        }
        await connected.requests.watch(connected.page);

        const editingEnds = from + EDIT_MINUTES * MINUTE;
        const editFont = async (font: (typeof edited)[number]) => {
            const pace = (60 * MINUTE) / font.editsPerHour;
            for (let i = 0; from + i * pace < editingEnds; i += 1) {
                await sleepUntil(from + i * pace);
                if (await edit(font.page, i)) font.edits += 1;
            }
            await waitForCloudLiveIdle(font.page);
            const [nodesHere, ...nodesThere] = await Promise.all(
                [font.page, ...font.watcherPages].map((page) =>
                    page.evaluate(() =>
                        JSON.stringify(
                            (window as any).currentFontModel.glyphs.map(
                                (glyph: any) =>
                                    (glyph.drawings[0]?.paths ?? []).map(
                                        (outline: any) =>
                                            outline.nodes.map(
                                                (node: any) => node.x
                                            )
                                    )
                            )
                        )
                    )
                )
            );
            // A watcher that stopped following would make watching look free.
            for (const nodes of nodesThere) expect(nodes).toBe(nodesHere);
            for (const page of [font.page, ...font.watcherPages]) {
                await page.context().close();
            }
        };
        const openRepeatedly = async () => {
            for (let n = 0; n < OPENS; n += 1) {
                const page = await newWindow(browser, 'opened', opened.session);
                await opened.requests.watch(page);
                await openCloudFont(page, opened.assetId);
                await page.context().close();
            }
        };
        await Promise.all([openRepeatedly(), ...edited.map(editFont)]);
        for (const font of edited) {
            const wanted = (EDIT_MINUTES / 60) * font.editsPerHour;
            expect(font.edits, font.id).toBeGreaterThan(wanted * 0.95);
        }

        // The rooms compact on their own. The idle font stays open until then.
        const to = nextMinute(Date.now() + SETTLE_MINUTES * MINUTE);
        await sleepUntil(to - 2 * MINUTE);
        const connectedMinutes = (Date.now() - from) / MINUTE;
        await connected.page.context().close();
        await sleepUntil(to);

        for (const [name, found] of errors) {
            expect(
                found.filter((error) => !error.startsWith('warning:')),
                name
            ).toEqual([]);
        }
        const run = {
            from: new Date(from).toISOString(),
            to: new Date(to).toISOString(),
            editMinutes: EDIT_MINUTES,
            settleMinutes: SETTLE_MINUTES,
            fonts: [
                ...edited.map((font) => ({
                    id: font.id,
                    assetId: font.assetId,
                    editsPerHour: font.editsPerHour,
                    watchers: font.watchers,
                    edits: font.edits,
                    workerRequests: font.requests.read()
                })),
                {
                    id: 'connected',
                    assetId: connected.assetId,
                    minutes: connectedMinutes,
                    workerRequests: connected.requests.read()
                },
                {
                    id: 'opened',
                    assetId: opened.assetId,
                    opens: OPENS,
                    workerRequests: opened.requests.read()
                }
            ]
        };
        const file = path.resolve('test-results/cloud-costs-run.json');
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, JSON.stringify(run, null, 2));
        console.log(`[cloud-costs] ${JSON.stringify(run)}`);
    } finally {
        await cleanupCloudCollabUsers(request, emails);
    }
});
