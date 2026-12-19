import { test, expect } from './fixtures';
import {
    openMemoryFont,
    waitForCanvasReady,
    waitForOpenSessionReady,
    waitForOverviewTilesRendered
} from './helpers/snapshot-helper';

/**
 * Adding a master writes a new layer into every glyph shard, one packet per
 * glyph. Per-packet work that repeated the whole commit made this freeze the
 * page for minutes on Fustat (about 1,000 glyphs).
 */
test('adding a master to a 1,000-glyph font finishes and keeps the page responsive', async ({
    page
}) => {
    test.setTimeout(240_000);
    await page.goto('/?test=true');
    await waitForCanvasReady(page);
    await openMemoryFont(page, 'Fustat.glyphs');
    await waitForOpenSessionReady(page, 'Fustat.glyphs');
    await page.waitForFunction(
        () => Number((window as any).fontManager?.editingFont?.length || 0) > 0,
        undefined,
        { timeout: 120_000 }
    );

    // Opening Fustat compiles and paints overview tiles.
    await waitForOverviewTilesRendered(page);
    const startup = await page.evaluate(() => {
        const textRun = (window as any).glyphCanvas?.textRunEditor;
        return {
            shapedCount: Array.isArray(textRun?.shapedGlyphs)
                ? textRun.shapedGlyphs.length
                : Array.isArray(textRun?.glyphNameBuffer)
                  ? textRun.glyphNameBuffer.length
                  : 0,
            tileCount: document.querySelectorAll(
                '#glyph-overview-container .glyph-tile'
            ).length
        };
    });
    expect(startup.shapedCount).toBeGreaterThan(0);
    expect(startup.tileCount).toBeGreaterThan(0);

    // Hydrate all glyphs on local sparse open so addStation exercises all ~1,000 glyph shards.
    await page.evaluate(async () => {
        await (window as any).fontManager?.hydrateAllLocalGlyphs?.();
    });

    const before = await page.evaluate(() => {
        const font = (window as any).currentFontModel;
        return {
            masters: font.stations.length,
            glyphs: font.glyphs.length
        };
    });
    expect(before.glyphs).toBeGreaterThan(1000);

    await page.evaluate(() => {
        const w = window as any;
        w.__addMasterResult = null;
        const startedAt = performance.now();
        w.currentFontModel
            .addStation(undefined, { location: { wght: 150 } })
            .then((station: { id?: string } | null) => {
                w.__addMasterResult = {
                    id: station?.id ?? null,
                    ms: performance.now() - startedAt
                };
            })
            .catch((error: Error) => {
                w.__addMasterResult = { error: String(error) };
            });
    });

    // Generous bound: a fixed build takes a few seconds; the regression
    // never finished.
    await page.waitForFunction(
        () => !!(window as any).__addMasterResult,
        undefined,
        {
            timeout: 90_000,
            polling: 500
        }
    );
    const result = await page.evaluate(() => (window as any).__addMasterResult);
    expect(result.error).toBeUndefined();
    expect(result.id).toBeTruthy();

    // The page answers again within a short time once the commit is out.
    await expect
        .poll(
            () =>
                Promise.race([
                    page.evaluate(() => 'ready'),
                    new Promise((resolve) =>
                        setTimeout(() => resolve('busy'), 2000)
                    )
                ]),
            { timeout: 60_000 }
        )
        .toBe('ready');

    const coverage = await page.evaluate((stationId: string) => {
        const font = (window as any).currentFontModel;
        const missing = font.glyphs
            .filter(
                (glyph: any) =>
                    !(glyph.drawings || []).some(
                        (drawing: any) => drawing?.station?.master === stationId
                    )
            )
            .map((glyph: any) => glyph.name);
        return { masters: font.stations.length, missing };
    }, result.id);
    expect(coverage.masters).toBe(before.masters + 1);
    expect(coverage.missing).toEqual([]);

    // Undo and redo must leave the compile worker in step. The editor writes
    // glyph-revision stamps into the core document that the worker gets no
    // packet of its own for; when those bytes were dropped, every later core
    // update stayed pending in the worker, so undo left it without masters
    // and compiling failed.
    await page.evaluate(() => {
        const w = window as any;
        w.__compiles = [];
        window.addEventListener('editingFontCompiled', (event) => {
            w.__compiles.push((event as CustomEvent).detail?.error ?? null);
        });
    });
    await page.evaluate(() => (window as any).focusView?.('view-fontinfo'));
    for (const [action, stations] of [
        ['undo', before.masters],
        ['redo', before.masters + 1]
    ] as const) {
        const compiledBefore = await page.evaluate(
            () => (window as any).__compiles.length
        );
        await page.evaluate(
            (action) => (window as any).toolbarWindowActions[action](),
            action
        );
        await expect
            .poll(
                () =>
                    page.evaluate(
                        () => (window as any).currentFontModel.stations.length
                    ),
                { timeout: 30_000 }
            )
            .toBe(stations);
        await expect
            .poll(
                () => page.evaluate(() => (window as any).__compiles.length),
                { timeout: 60_000 }
            )
            .toBeGreaterThan(compiledBefore);
        const errors = await page.evaluate(() =>
            (window as any).__compiles.filter(Boolean).map(String)
        );
        expect(errors).toEqual([]);
        expect(
            await page.evaluate(() =>
                /Compilation Error/.test(document.body.innerText)
            )
        ).toBe(false);
    }
});
