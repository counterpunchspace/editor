/**
 * How the cloud copes with one very large font: save it, edit it, open it in
 * a second window and check that both agree. Prints times, memory and refused
 * requests, and writes them to `test-results/cloud-large-font.jsonl`.
 *
 * Run with CLOUD_COLLAB_LARGE_FONT=<path of a font source file> and
 * `--project=cloud-collab-large-font`. CI runs it on staging with
 * CLOUD_COLLAB_LARGE_FONT=grown, a font of about 45 MiB made of copies of the
 * Latin skill’s outlines. The size limit of the whole font is left out in
 * this window, so that the test shows what happens beyond it; the limit per
 * room stays.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { type Page } from '@playwright/test';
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
    LOCAL_ROOM_ORIGIN,
    LOCAL_WEBSITE_ORIGIN
} from './helpers/cloud-collab-session';
import {
    CLOUD_TEST_FONT_URL,
    collectPageErrors,
    editorHrefWithTestMode,
    glyphNodeXAt,
    gotoEditorPage,
    moveGlyphNodeThroughModel,
    saveCurrentFontToCloud,
    waitForCloudLiveIdle
} from './helpers/cloud-collab-e2e';

const MINUTE = 60_000;
/**
 * About 45 MiB in the cloud. What a run costs depends on the number of glyphs,
 * so the size comes from heavy glyphs (`OUTLINE_COPIES`), not from many.
 */
const GLYPH_COPIES = 3;
const OUTLINE_COPIES = 9;
/** `DB_NAME` of `cloud-durable-wal.ts`. */
const WAL_STORE = 'counterpunch-cloud-outbox';
const BLOCKED_MS = 3000;
const FONT =
    process.env.CLOUD_COLLAB_LARGE_FONT === 'grown'
        ? grownFont()
        : process.env.CLOUD_COLLAB_LARGE_FONT || '';
const WAIT = Number(process.env.LARGE_FONT_WAIT_MINUTES || 20) * MINUTE;
const PIECE = 8 * 2 ** 20;

test('a very large font saves, edits and opens again', async ({
    browser,
    request
}) => {
    test.skip(!FONT, 'CLOUD_COLLAB_LARGE_FONT names no font');
    test.setTimeout(75 * MINUTE);
    const runId = `large-${Date.now().toString(36)}`;
    const email = `e2e-${runId}@counterpunch.test`;
    const name = `${runId}${path.extname(FONT)}`;
    const result: Record<string, unknown> = {
        from: new Date().toISOString(),
        font: path.basename(FONT),
        fileMiB: mib(fs.statSync(FONT).size)
    };
    const refused: Record<string, number> = {};
    const errors: Array<[string, string[]]> = [];
    const sockets = new Map<string, string[]>();
    let sent = 0;

    const timed = async <T>(what: string, run: () => Promise<T>) => {
        const start = Date.now();
        let peak = 0;
        const sample = setInterval(() => {
            peak = Math.max(peak, largestRendererMiB());
        }, 2000);
        try {
            return await run();
        } finally {
            clearInterval(sample);
            result[`${what}Seconds`] = Math.round((Date.now() - start) / 1000);
            result[`${what}PeakMiB`] = peak;
            console.log(
                `[large-font] ${what}: ${result[`${what}Seconds`]} s, browser process up to ${peak} MiB`
            );
        }
    };
    const session = await bootstrapCloudCollabSession(request, email, 'owner');
    const newWindow = async (label: string): Promise<Page> => {
        const context = await browser.newContext();
        await attachCloudCollabCookies(context, session);
        const page = await context.newPage();
        errors.push([label, await collectPageErrors(page)]);
        const opened = Date.now();
        page.on('websocket', (socket) => {
            const room = decodeURIComponent(
                new URL(socket.url()).pathname.split('/').pop() ?? ''
            );
            const frames: string[] = [];
            sockets.set(`${label} ${room} ${sockets.size}`, frames);
            // Only the kind of a message: some carry a room token.
            const note = (what: string, payload: string | Buffer = '') =>
                frames.push(
                    `${((Date.now() - opened) / 1000).toFixed(1)} s ${what} ${payload.length} ${typeof payload === 'string' ? (/"type":"([\w-]+)"/.exec(payload)?.[1] ?? '') : ''}`
                );
            note('open');
            socket.on('framesent', ({ payload }) => note('>', payload));
            socket.on('framereceived', ({ payload }) => note('<', payload));
            socket.on('close', () => note('close'));
        });
        page.on('console', (message) => {
            const text = message.text();
            if (/CloudOpenPhases|time[d-]* ?out|bootstrap/i.test(text)) {
                const seconds = Math.round((Date.now() - opened) / 1000);
                console.log(
                    `[large-font] ${label} after ${seconds} s: ${text.slice(0, 600)}`
                );
            }
        });
        page.on('response', (response) => {
            const url = response.url();
            if (
                response.status() >= 400 &&
                (url.startsWith(LOCAL_ROOM_ORIGIN) ||
                    url.startsWith(LOCAL_WEBSITE_ORIGIN))
            ) {
                const key = `${label} ${response.status()} ${new URL(url).pathname.replace(/[A-Za-z0-9_-]{16,}/g, '…')}`;
                refused[key] = (refused[key] ?? 0) + 1;
            }
        });
        page.on('request', (r) => {
            if (r.url().startsWith(LOCAL_ROOM_ORIGIN)) sent += 1;
        });
        return page;
    };

    try {
        const page = await newWindow('first');
        await page.goto(CLOUD_TEST_FONT_URL);
        await waitForCanvasReady(page);
        // In pieces: Playwright’s connection breaks on one answer of this size.
        // Not as a request: the deployed editor’s service worker answers those.
        const size = fs.statSync(FONT).size;
        await page.exposeFunction('largeFontPiece', (start: number) => {
            const piece = Buffer.alloc(Math.min(PIECE, size - start));
            const file = fs.openSync(FONT, 'r');
            fs.readSync(file, piece, 0, piece.length, start);
            fs.closeSync(file);
            return piece.toString('base64');
        });
        await timed('openFile', async () => {
            await page.evaluate(
                async ({ to, size, piece }) => {
                    const bytes = new Uint8Array(size);
                    for (let at = 0; at < size; at += piece) {
                        const part = atob(
                            await (window as any).largeFontPiece(at)
                        );
                        for (let i = 0; i < part.length; i += 1)
                            bytes[at + i] = part.charCodeAt(i);
                    }
                    await (window as any).pluginRegistry
                        .get('memory')
                        .getAdapter()
                        .writeFile(to, bytes);
                },
                { to: `/user/${name}`, size, piece: PIECE }
            );
            await openMemoryFont(page, name);
            await waitForOpenSessionReady(page, name, WAIT);
            await waitForBridgeReady(page);
        });
        const opened = await page.evaluate(() => {
            const font = (window as any).currentFontModel;
            const glyph = font.glyphs.find(
                (each: any) => each.drawings?.[0]?.paths?.[0]?.nodes?.length
            );
            // Only for this test: the server and this window refuse a font of
            // more than 20 MiB, and the server goes by what the window says.
            const plugin = (window as any).cloudPlugin;
            plugin._getCloudAssetSizePolicy = () => null;
            plugin._ensureCloudSizePolicy = async () => null;
            return { edited: glyph.name };
        });
        await page.route('**/api/cloud/assets', async (route) => {
            if (route.request().method() !== 'POST') return route.fallback();
            const body = route.request().postDataJSON();
            result.cloudMiB = mib(body.estimatedSeedBytes);
            console.log(`[large-font] cloud form: ${result.cloudMiB} MiB`);
            await route.continue({
                postData: JSON.stringify({ ...body, estimatedSeedBytes: 1 })
            });
        });
        const assetId = await timed('save', async () => {
            const id = await saveCurrentFontToCloud(page, runId);
            await waitForCloudLiveIdle(page, WAIT);
            return id;
        });
        result.saveRequests = sent;
        result.assetId = assetId;
        const glyphs = await glyphNames(page);
        result.glyphs = glyphs.length;
        expect(glyphs.length).toBeGreaterThan(1000);
        sent = 0;

        const edit = (label: string, deltaX: number) =>
            moveGlyphNodeThroughModel(page, {
                glyphName: opened.edited,
                nodeIndex: 0,
                deltaX,
                label
            });
        const first = await timed('edit', async () => {
            const moved = await edit('large font edit', 7);
            await waitForCloudLiveIdle(page, WAIT);
            return moved;
        });

        const second = await newWindow('second');
        // CLOUD_COLLAB_LARGE_FONT_PROFILE=1 shows where a slow opening goes.
        // A slower computer is busy with the font for seconds just when it opens
        // the store of unsent edits. Blocking the page there shows on every
        // machine what once kept fonts of 170 MiB from connecting (CT-166).
        await second.addInitScript(
            ({ store, ms }) => {
                const { open } = IDBFactory.prototype;
                IDBFactory.prototype.open = function (name, version) {
                    const request = open.call(this, name, version);
                    if (name === store)
                        queueMicrotask(() => {
                            const end = performance.now() + ms;
                            while (performance.now() < end);
                            (window as any).__blockedOnOpen = true;
                        });
                    return request;
                };
            },
            { store: WAL_STORE, ms: BLOCKED_MS }
        );
        const profiler = process.env.CLOUD_COLLAB_LARGE_FONT_PROFILE
            ? await second.context().newCDPSession(second)
            : null;
        await profiler?.send('Profiler.enable');
        await profiler?.send('Profiler.setSamplingInterval', {
            interval: 2000
        });
        await profiler?.send('Profiler.start');
        const watch = setInterval(async () => {
            const state = await second.evaluate(openingState).catch(String);
            console.log(`[large-font] opening: ${JSON.stringify(state)}`);
        }, 15_000);
        await timed('openCloud', async () => {
            await gotoEditorPage(
                second,
                editorHrefWithTestMode(
                    `${LOCAL_EDITOR_ORIGIN}/?file=cloud:///${encodeURIComponent(assetId)}`
                )
            );
            await waitForCanvasReady(second);
            await waitForOpenSessionReady(second, assetId, WAIT);
            await waitForBridgeReady(second);
            await waitForCloudLiveIdle(second, WAIT);
        }).finally(() => clearInterval(watch));
        if (profiler) {
            const { profile } = await profiler.send('Profiler.stop');
            fs.mkdirSync('test-results', { recursive: true });
            fs.writeFileSync(
                'test-results/cloud-large-font.cpuprofile',
                JSON.stringify(profile)
            );
        }
        result.openRequests = sent;
        expect(
            await second.evaluate(() => (window as any).__blockedOnOpen)
        ).toBe(true);
        expect(await glyphNames(second)).toEqual(glyphs);
        // A large font loads its glyphs as they are needed.
        await second.evaluate(async (glyph) => {
            const { fontManager } = window as any;
            if (fontManager.getSparseResidencyMode?.() !== 'cloud') return;
            await fontManager.ensureSparseHydration({
                glyphNames: [glyph],
                purpose: 'ui'
            });
        }, opened.edited);
        const seen = () =>
            glyphNodeXAt(second, opened.edited, first.layerId, first.nodeIndex);
        await expect.poll(seen, { timeout: MINUTE }).toBe(first.newX);
        await timed('liveEdit', async () => {
            const next = await edit('large font live edit', 5);
            await expect.poll(seen, { timeout: MINUTE }).toBe(next.newX);
        });
        for (const [label, messages] of errors) {
            const failures = messages.filter((m) => !m.startsWith('warning'));
            expect(failures, `page errors of ${label}`).toEqual([]);
        }
    } finally {
        result.refused = refused;
        result.errors = errors.map(([label, list]) => [
            label,
            list.slice(0, 5)
        ]);
        for (const context of browser.contexts()) await context.close();
        try {
            await timed('delete', () =>
                cleanupCloudCollabUsers(request, [email])
            );
        } finally {
            // What Cloudflare billed can be looked up with these two times.
            result.to = new Date().toISOString();
            console.log(`[large-font] ${JSON.stringify(result)}`);
            fs.mkdirSync('test-results', { recursive: true });
            fs.writeFileSync(
                'test-results/cloud-large-font-sockets.json',
                JSON.stringify(Object.fromEntries(sockets), null, 1)
            );
            fs.appendFileSync(
                'test-results/cloud-large-font.jsonl',
                `${JSON.stringify(result)}\n`
            );
        }
    }
});

/** Every glyph of the font, whether this window has loaded it or not. */
async function glyphNames(page: Page): Promise<string[]> {
    return page.evaluate(() =>
        (window as any).patchSyncEngine.fontMap.get('glyphOrder').toArray()
    );
}

/** What a window that opens a cloud font is waiting for. */
function openingState() {
    const w = window as any;
    const id = w.cloudPlugin?.activeAssetId;
    return {
        overlayHidden: document
            .getElementById('loading-overlay')
            ?.classList.contains('hidden'),
        file: w.stateManager?.getStateSnapshot?.()?.state?.editor_file,
        glyphs: w.currentFontModel?.glyphs?.length,
        startupReleased: performance.getEntriesByName(
            'cp:font.lifecycle.startupReleased'
        ).length,
        compile: w.autoCompileManager?.getStatus?.(),
        connection: w.cloudPlugin?.connectionStatus,
        openError: w.__cloudOpenError,
        pending: id && w.cloudPlugin.getAssetPendingSyncCount(id),
        residency: w.fontManager?.getSparseResidencyMode?.(),
        dialog: document
            .querySelector('.modal.active, dialog[open]')
            ?.textContent?.slice(0, 200)
    };
}

/** The Latin skill’s font with more glyphs and many more outlines in each. */
function grownFont(): string {
    const font = JSON.parse(
        fs.readFileSync(
            path.resolve(
                __dirname,
                '../../plugins/skills/latin/counterpunch_latin/data/latin.babelfont'
            ),
            'utf8'
        )
    );
    const drawn = font.glyphs.filter((glyph: any) =>
        glyph.layers?.some((drawing: any) =>
            drawing.shapes?.some((shape: any) => shape.nodes)
        )
    );
    for (const glyph of drawn)
        for (const drawing of glyph.layers)
            drawing.shapes = Array.from(
                { length: OUTLINE_COPIES },
                () => drawing.shapes
            ).flat();
    const original = JSON.stringify(drawn);
    for (let copy = 1; copy < GLYPH_COPIES; copy += 1) {
        for (const glyph of JSON.parse(original)) {
            glyph.name += `.copy${copy}`;
            glyph.codepoints = [];
            delete glyph.id;
            for (const drawing of glyph.layers) drawing.id += `.copy${copy}`;
            font.glyphs.push(glyph);
        }
    }
    const file = path.join(os.tmpdir(), `grown-${process.pid}.babelfont`);
    fs.writeFileSync(file, JSON.stringify(font));
    return file;
}

function mib(bytes: number): number {
    return Math.round((bytes / 2 ** 20) * 10) / 10;
}

/** Resident memory of the largest page process that Playwright started. */
function largestRendererMiB(): number {
    const sizes = execFileSync('ps', ['-axo', 'rss=,command='], {
        encoding: 'utf8',
        maxBuffer: 2 ** 26
    })
        .split('\n')
        .filter(
            (line) =>
                line.includes('--type=renderer') &&
                /playwright|--headless|enable-automation/.test(line)
        )
        .map((line) => Number(line.trim().split(' ')[0]));
    return Math.round(Math.max(0, ...sizes) / 1024);
}
