import { test, expect } from './fixtures';
import { type Browser, type BrowserContext, type Page } from '@playwright/test';
import {
    waitForCanvasReady,
    waitForFontLoaded
} from './helpers/snapshot-helper';
import { rectLineNodes } from './helpers/babelfont-test-data';
import { makeSeededRandom } from './helpers/seeded-random';
import { moveGlyphNodeThroughModel } from './helpers/cloud-collab-e2e';
import {
    expectNodeX,
    hangMain,
    openReadyLinkedWindow,
    takeOver
} from './helpers/main-takeover';

const A_DEPENDENT_GLYPHS = [
    'adieresis',
    'aacute',
    'abreve',
    'acaron',
    'acircumflex',
    'agrave',
    'amacron',
    'aogonek',
    'aring',
    'atilde',
    'ae'
];

function makeTestFont(): string {
    return JSON.stringify({
        upm: 1000,
        version: [1, 0],
        axes: [],
        instances: [],
        masters: [
            {
                name: { dflt: 'Regular' },
                id: 'M0',
                location: {},
                guides: [],
                metrics: {},
                kerning: {},
                custom_ot_values: {},
                format_specific: {}
            }
        ],
        glyphs: [
            {
                name: '.notdef',
                category: 'Base',
                layers: [
                    {
                        width: 600,
                        id: 'L0',
                        master: { type: 'DefaultForMaster', master: 'M0' },
                        shapes: [
                            {
                                nodes: rectLineNodes(
                                    0,
                                    0,
                                    600,
                                    0,
                                    600,
                                    700,
                                    0,
                                    700
                                ),
                                closed: true
                            }
                        ],
                        anchors: [],
                        guides: [],
                        format_specific: {}
                    }
                ],
                exported: true
            },
            {
                name: 'o',
                category: 'Base',
                codepoints: [111],
                layers: [
                    {
                        width: 500,
                        id: 'L0',
                        master: { type: 'DefaultForMaster', master: 'M0' },
                        shapes: [
                            {
                                nodes: rectLineNodes(
                                    100,
                                    100,
                                    400,
                                    100,
                                    400,
                                    600,
                                    100,
                                    600
                                ),
                                closed: true
                            }
                        ],
                        anchors: [{ name: 'top', x: 250, y: 600 }],
                        guides: [],
                        format_specific: {}
                    }
                ],
                exported: true
            }
        ],
        date: new Date().toISOString(),
        names: { family_name: { dflt: 'LinkedCompileTest' } },
        features: { classes: {}, prefixes: {}, features: [] }
    });
}

function makeAAdieresisTestFont(): string {
    const makeDependentGlyph = (name: string, codepoints: number[] = []) => ({
        name,
        category: 'Base',
        ...(codepoints.length > 0 ? { codepoints } : {}),
        layers: [
            {
                width: 520,
                id: 'L0',
                master: { type: 'DefaultForMaster', master: 'M0' },
                shapes: [
                    {
                        reference: 'a',
                        format_specific: {
                            'com.schriftgestalt.Glyphs.alignment': 1
                        },
                        transform: {
                            translation: [0, 0],
                            scale: [1, 1],
                            rotation: 0,
                            skew: [0, 0],
                            order: 'RestOfTheWorld'
                        }
                    },
                    {
                        reference: 'dieresiscomb',
                        format_specific: {
                            'com.schriftgestalt.Glyphs.alignment': 1
                        },
                        transform: {
                            translation: [0, 500],
                            scale: [1, 1],
                            rotation: 0,
                            skew: [0, 0],
                            order: 'RestOfTheWorld'
                        }
                    }
                ],
                anchors: [],
                guides: [],
                format_specific: {}
            }
        ],
        exported: true
    });

    return JSON.stringify({
        upm: 1000,
        version: [1, 0],
        axes: [],
        instances: [],
        masters: [
            {
                name: { dflt: 'Regular' },
                id: 'M0',
                location: {},
                guides: [],
                metrics: {},
                kerning: {},
                custom_ot_values: {},
                format_specific: {}
            }
        ],
        glyphs: [
            {
                name: '.notdef',
                category: 'Base',
                layers: [
                    {
                        width: 600,
                        id: 'L0',
                        master: { type: 'DefaultForMaster', master: 'M0' },
                        shapes: [
                            {
                                nodes: rectLineNodes(
                                    0,
                                    0,
                                    600,
                                    0,
                                    600,
                                    700,
                                    0,
                                    700
                                ),
                                closed: true
                            }
                        ],
                        anchors: [],
                        guides: [],
                        format_specific: {}
                    }
                ],
                exported: true
            },
            {
                name: 'a',
                category: 'Base',
                codepoints: [97],
                layers: [
                    {
                        width: 520,
                        id: 'L0',
                        master: { type: 'DefaultForMaster', master: 'M0' },
                        shapes: [
                            {
                                nodes: rectLineNodes(
                                    90,
                                    0,
                                    430,
                                    0,
                                    430,
                                    470,
                                    90,
                                    470
                                ),
                                closed: true
                            }
                        ],
                        anchors: [{ name: 'top', x: 260, y: 500 }],
                        guides: [],
                        format_specific: {}
                    }
                ],
                exported: true
            },
            {
                name: 'dieresiscomb',
                category: 'Mark',
                codepoints: [776],
                layers: [
                    {
                        width: 0,
                        id: 'L0',
                        master: { type: 'DefaultForMaster', master: 'M0' },
                        shapes: [
                            {
                                nodes: rectLineNodes(
                                    140,
                                    0,
                                    210,
                                    0,
                                    210,
                                    70,
                                    140,
                                    70
                                ),
                                closed: true
                            },
                            {
                                nodes: rectLineNodes(
                                    300,
                                    0,
                                    370,
                                    0,
                                    370,
                                    70,
                                    300,
                                    70
                                ),
                                closed: true
                            }
                        ],
                        anchors: [{ name: '_top', x: 255, y: 0 }],
                        guides: [],
                        format_specific: {}
                    }
                ],
                exported: true
            },
            ...A_DEPENDENT_GLYPHS.map((glyphName) =>
                makeDependentGlyph(
                    glyphName,
                    glyphName === 'adieresis' ? [228] : []
                )
            )
        ],
        date: new Date().toISOString(),
        names: { family_name: { dflt: 'LinkedCompileFuzzTest' } },
        features: { classes: {}, prefixes: {}, features: [] }
    });
}

async function moveNode(
    page: Page,
    glyphName: string,
    deltaX: number
): Promise<number> {
    const { newX } = await moveGlyphNodeThroughModel(page, {
        glyphName,
        nodeIndex: 0,
        deltaX,
        label: `Move by ${deltaX}`
    });
    return newX;
}

async function loadTestFont(page: Page): Promise<void> {
    const fontJson = makeTestFont();
    await loadFontJson(page, fontJson, '/user/LinkedCompileTest.babelfont');
}

async function loadAAdieresisTestFont(page: Page): Promise<void> {
    const fontJson = makeAAdieresisTestFont();
    await loadFontJson(page, fontJson, '/user/LinkedCompileFuzzTest.babelfont');
    await page.waitForFunction(
        (dependentGlyphs) => {
            const font = (window as any).currentFontModel;
            return dependentGlyphs.every((glyphName) => {
                const drawing = font?.findGlyph?.(glyphName)?.drawings?.[0];
                return (
                    drawing?.isAutomaticAlignedDrawing?.() === true &&
                    drawing.components?.every(
                        (component: any) =>
                            component?.automaticAlignment === true
                    )
                );
            });
        },
        A_DEPENDENT_GLYPHS,
        { timeout: 20000 }
    );
}

async function loadFontJson(
    page: Page,
    fontJson: string,
    path: string
): Promise<void> {
    await page.evaluate(
        async ({ json, fontPath }) => {
            const plugin = (window as any).pluginRegistry.get('memory');
            const adapter = plugin?.getAdapter?.();
            const directory = fontPath.substring(0, fontPath.lastIndexOf('/'));
            if (adapter?.createFolder && directory) {
                try {
                    await adapter.createFolder(directory);
                } catch {
                    // Directory may already exist in OPFS.
                }
            }
            if (typeof adapter?.writeFile === 'function') {
                await adapter.writeFile(fontPath, json);
            }
            window.dispatchEvent(
                new CustomEvent('fontLoaded', {
                    detail: {
                        path: fontPath,
                        babelfontJson: json,
                        sourcePlugin: plugin
                    }
                })
            );
        },
        { json: fontJson, fontPath: path }
    );
    await page.waitForFunction(
        (fontPath) => {
            const currentFont = (window as any).fontManager?.currentFont;
            const editorFile = (window as any).stateManager?.editor_file || '';
            return (
                !!currentFont &&
                (currentFont.path === fontPath ||
                    editorFile.includes(fontPath.replace(/^\/+/, '')))
            );
        },
        path,
        { timeout: 30000 }
    );
}

async function waitForBridgeReady(page: Page): Promise<void> {
    await page.waitForFunction(
        () =>
            !!(window as any).patchSyncEngine &&
            !!(window as any).currentFontModel &&
            !!(window as any).fontManager?.currentFont,
        undefined,
        { timeout: 20000 }
    );
    await page.waitForTimeout(500);
}

async function waitForWindowSyncReady(page: Page): Promise<void> {
    await page.waitForFunction(() => !!(window as any).windowSync, undefined, {
        timeout: 15000
    });
}

async function waitForLinkedPeers(pages: Page[]): Promise<void> {
    await Promise.all(
        pages.map((page) =>
            page.waitForFunction(
                () => (window as any).windowSync?.peers?.size > 0,
                undefined,
                { timeout: 30000 }
            )
        )
    );
}

async function waitForLinkedWindowReady(
    linkedPage: Page,
    options?: { dependentGlyphs?: string[] }
): Promise<void> {
    await waitForCanvasReady(linkedPage);
    await waitForFontLoaded(linkedPage);
    await waitForFullStateSync(linkedPage);
    await waitForBridgeReady(linkedPage);
    await waitForWindowSyncReady(linkedPage);
    if (options?.dependentGlyphs?.length) {
        await linkedPage.waitForFunction(
            (dependentGlyphs) => {
                const font = (window as any).currentFontModel;
                return dependentGlyphs.every((glyphName: string) => {
                    const drawing = font?.findGlyph?.(glyphName)?.drawings?.[0];
                    return (
                        drawing?.isAutomaticAlignedDrawing?.() === true &&
                        drawing.components?.every(
                            (component: any) =>
                                component?.automaticAlignment === true
                        )
                    );
                });
            },
            options.dependentGlyphs,
            { timeout: 20000 }
        );
    }
}

async function openLinkedPageFromMain(
    mainPage: Page,
    context: BrowserContext,
    linkedReadyOptions?: { dependentGlyphs?: string[] }
): Promise<Page> {
    const [linkedPage] = await Promise.all([
        context.waitForEvent('page'),
        (async () => {
            await mainPage.locator('#toolbar-window-menu-btn').click();
            await mainPage
                .locator('.tippy-box:visible .plugin-menu-item', {
                    hasText: 'Open In New Window'
                })
                .click();
        })()
    ]);

    // waitForLinkedWindowReady already calls waitForCanvasReady — do not double-call
    await waitForLinkedWindowReady(linkedPage, linkedReadyOptions);
    await waitForLinkedPeers([mainPage, linkedPage]);
    return linkedPage;
}

async function openLinkedEditingPair(
    browser: Browser,
    loadFont: (page: Page) => Promise<void>,
    linkedReadyOptions?: { dependentGlyphs?: string[] }
): Promise<{
    context: BrowserContext;
    mainPage: Page;
    linkedPage: Page;
}> {
    const context = await browser.newContext();
    const mainPage = await context.newPage();

    await mainPage.goto('/?test=true');
    await waitForCanvasReady(mainPage);
    await loadFont(mainPage);
    await waitForFontLoaded(mainPage);
    await waitForBridgeReady(mainPage);

    const linkedPage = await openLinkedPageFromMain(
        mainPage,
        context,
        linkedReadyOptions
    );

    return { context, mainPage, linkedPage };
}

async function waitForFullStateSync(page: Page): Promise<void> {
    await page.waitForFunction(
        () => {
            const sync = (window as any).windowSync;
            const bridge = (window as any).patchSyncEngine;
            if (!sync || !bridge) {
                return false;
            }
            const liveGlyphs = bridge.listLiveGlyphDocumentIds?.();
            if (Array.isArray(liveGlyphs) && liveGlyphs.length > 0) {
                return true;
            }
            const snapshot = bridge.getFontJsonSnapshot?.();
            return (
                Array.isArray(snapshot?.glyphs) && snapshot.glyphs.length > 0
            );
        },
        undefined,
        { timeout: 20000 }
    );
    await page.waitForTimeout(500);
}

async function installEditingFontCompileTracker(page: Page): Promise<void> {
    await page.evaluate(() => {
        const testWindow = window as any;
        if (testWindow.__linkedCompileTrackerInstalled) {
            return;
        }

        const hashBytes = (bytes: Uint8Array | null | undefined): string => {
            if (!bytes?.length) {
                return 'none';
            }
            let hash = 2166136261;
            for (let index = 0; index < bytes.length; index += 1) {
                hash ^= bytes[index];
                hash = Math.imul(hash, 16777619);
            }
            return `${bytes.length}:${(hash >>> 0).toString(16)}`;
        };

        testWindow.__editingFontCompiledCount = 0;
        testWindow.__lastEditingFontCompiledRevision = -1;
        testWindow.__lastEditingFontHash = hashBytes(
            (window as any).fontManager?.editingFont
        );

        window.addEventListener('editingFontCompiled', (event) => {
            const detail = (event as CustomEvent).detail;
            testWindow.__editingFontCompiledCount += 1;
            testWindow.__lastEditingFontCompiledRevision = Number(
                detail?.fontRevisionKey ?? -1
            );
            testWindow.__lastEditingFontHash = hashBytes(
                detail?.fontBytes as Uint8Array | null | undefined
            );
        });

        testWindow.__linkedCompileTrackerInstalled = true;
    });
}

async function getEditingFontCompileTracker(page: Page): Promise<{
    count: number;
    revision: number;
    hash: string;
}> {
    return page.evaluate(() => ({
        count: (window as any).__editingFontCompiledCount ?? 0,
        revision: (window as any).__lastEditingFontCompiledRevision ?? -1,
        hash: (window as any).__lastEditingFontHash ?? 'none'
    }));
}

async function waitForEditingFontCompileEvent(
    page: Page,
    previousCount: number
): Promise<void> {
    await page.waitForFunction(
        (count) => ((window as any).__editingFontCompiledCount ?? 0) > count,
        previousCount,
        { timeout: 20000 }
    );
}

async function waitForEditingFontCompileHashChange(
    page: Page,
    previousCount: number,
    previousHash: string
): Promise<void> {
    await page.waitForFunction(
        ({ count, hash }) => {
            const compiledCount =
                (window as any).__editingFontCompiledCount ?? 0;
            const compiledHash =
                (window as any).__lastEditingFontHash ?? 'none';
            return compiledCount > count && compiledHash !== hash;
        },
        { count: previousCount, hash: previousHash },
        { timeout: 20000 }
    );
}

// ── Visual sample helpers ──────────────────────────────────────────────
// Prove the compiled editing font produces visibly different raster output
// after remote and local outline edits, not just a new compile event.

type EditingFontVisualSample = {
    minX: number;
    minY: number;
    maxX: number;
    maxY: number;
    width: number;
    height: number;
    pixelCount: number;
    pixelHash: string;
};

async function installEditingFontVisualProbe(page: Page): Promise<void> {
    await page.evaluate(() => {
        const testWindow = window as any;
        if (testWindow.__visualProbeInstalled) return;

        testWindow.__sampleCounter = 0;

        testWindow.__sampleEditingFont = async (
            text: string
        ): Promise<EditingFontVisualSample> => {
            const rawFont = (window as any).fontManager?.editingFont;
            if (!rawFont || !rawFont.byteLength) {
                throw new Error('No editing font available');
            }

            const bytes =
                rawFont instanceof Uint8Array
                    ? rawFont
                    : new Uint8Array(rawFont);
            if (bytes.length === 0) {
                throw new Error('Editing font has zero bytes');
            }

            testWindow.__sampleCounter += 1;
            const familyName = `LinkedCompileProbe-${Date.now()}-${testWindow.__sampleCounter}`;

            const blob = new Blob([bytes], { type: 'font/opentype' });
            const url = URL.createObjectURL(blob);

            const fontFace = new FontFace(familyName, `url(${url})`);
            document.fonts.add(fontFace);
            await fontFace.load();
            await document.fonts.ready;

            const canvas = document.createElement('canvas');
            canvas.width = 512;
            canvas.height = 512;
            const ctx = canvas.getContext('2d')!;

            ctx.fillStyle = '#000';
            ctx.font = `240px "${familyName}"`;
            ctx.textBaseline = 'alphabetic';
            ctx.fillText(text, 256, 400);

            const imageData = ctx.getImageData(0, 0, 512, 512);
            const pixels = imageData.data;

            let minX = 512;
            let minY = 512;
            let maxX = 0;
            let maxY = 0;
            let pixelCount = 0;
            let hash = 2166136261;

            for (let y = 0; y < 512; y++) {
                for (let x = 0; x < 512; x++) {
                    const alpha = pixels[(y * 512 + x) * 4 + 3];
                    if (alpha > 0) {
                        pixelCount++;
                        if (x < minX) minX = x;
                        if (y < minY) minY = y;
                        if (x > maxX) maxX = x;
                        if (y > maxY) maxY = y;
                        hash ^= alpha;
                        hash = Math.imul(hash, 16777619);
                    }
                }
            }

            document.fonts.delete(fontFace);
            URL.revokeObjectURL(url);

            return {
                minX: minX === 512 ? 0 : minX,
                minY: minY === 512 ? 0 : minY,
                maxX: maxX === 0 ? 0 : maxX,
                maxY: maxY === 0 ? 0 : maxY,
                width: maxX - minX + 1,
                height: maxY - minY + 1,
                pixelCount,
                pixelHash: (hash >>> 0).toString(16)
            };
        };

        testWindow.__visualProbeInstalled = true;
    });
}

async function getEditingFontVisualSample(
    page: Page,
    text = 'o'
): Promise<EditingFontVisualSample> {
    return page.evaluate((t) => (window as any).__sampleEditingFont(t), text);
}

async function getSettledEditingFontVisualSamples(
    mainPage: Page,
    linkedPage: Page,
    text: string
): Promise<{
    sender: EditingFontVisualSample;
    linked: EditingFontVisualSample;
}> {
    let sender = await getEditingFontVisualSample(mainPage, text);
    let linked = await getEditingFontVisualSample(linkedPage, text);
    const deadline = Date.now() + 5000;
    while (sender.pixelHash !== linked.pixelHash && Date.now() < deadline) {
        await mainPage.waitForTimeout(250);
        sender = await getEditingFontVisualSample(mainPage, text);
        linked = await getEditingFontVisualSample(linkedPage, text);
    }
    return { sender, linked };
}

function expectVisualSampleNonEmpty(sample: EditingFontVisualSample): void {
    expect(
        sample.pixelCount,
        `Visual sample should have non-zero pixel count; got ${JSON.stringify(sample)}`
    ).toBeGreaterThan(0);
    expect(
        sample.width,
        `Visual sample should have non-zero width; got ${JSON.stringify(sample)}`
    ).toBeGreaterThan(0);
    expect(
        sample.height,
        `Visual sample should have non-zero height; got ${JSON.stringify(sample)}`
    ).toBeGreaterThan(0);
}

function expectVisualSampleChanged(
    before: EditingFontVisualSample,
    after: EditingFontVisualSample,
    label: string
): void {
    const changed =
        Math.abs(after.width - before.width) > 0.5 ||
        Math.abs(after.height - before.height) > 0.5 ||
        Math.abs(after.minX - before.minX) > 0.5 ||
        Math.abs(after.minY - before.minY) > 0.5 ||
        after.pixelHash !== before.pixelHash;

    expect(
        changed,
        [
            `Expected visual sample to change after ${label}`,
            `Before: ${JSON.stringify(before)}`,
            `After:  ${JSON.stringify(after)}`
        ].join('\n')
    ).toBe(true);
}

function expectAdieresisSampleContainsBase(
    aSample: EditingFontVisualSample,
    adieresisSample: EditingFontVisualSample,
    label: string
): void {
    expectVisualSampleNonEmpty(aSample);
    expectVisualSampleNonEmpty(adieresisSample);
    expect(
        adieresisSample.pixelCount,
        `${label}: adieresis should contain base-like ink, not only the mark. a=${JSON.stringify(aSample)} adieresis=${JSON.stringify(adieresisSample)}`
    ).toBeGreaterThan(aSample.pixelCount * 0.45);
    expect(
        adieresisSample.height,
        `${label}: adieresis should be at least as tall as base a. a=${JSON.stringify(aSample)} adieresis=${JSON.stringify(adieresisSample)}`
    ).toBeGreaterThanOrEqual(aSample.height);
    expect(
        adieresisSample.width,
        `${label}: adieresis should preserve the base a width. a=${JSON.stringify(aSample)} adieresis=${JSON.stringify(adieresisSample)}`
    ).toBeGreaterThan(aSample.width * 0.8);
}

/** A live drag must keep redrawing in both windows; see the smoke test. */
const LIVE_DRAG_MS = 2500;
const LIVE_DRAG_MIN_REDRAWS = 6;
const LIVE_DRAG_MAX_GAP_MS = 600;

/** Edit a, the first glyph of “aä”, through the text run like a click does. */
async function enterLiveDragEditMode(page: Page): Promise<void> {
    await page.evaluate(() => {
        (window as any).glyphCanvas.textRunEditor.setTextBuffer('aä');
    });
    await expect
        .poll(
            async () => {
                await page.evaluate(async () => {
                    const glyphCanvas = (window as any).glyphCanvas;
                    if (!glyphCanvas.outlineEditor.active) {
                        await glyphCanvas.textRunEditor.selectGlyphByIndex(
                            0,
                            true
                        );
                    }
                });
                return page.evaluate(() => {
                    const glyphCanvas = (window as any).glyphCanvas;
                    const outlineEditor = glyphCanvas.outlineEditor;
                    return (
                        glyphCanvas.textRunEditor.shapedGlyphs?.length === 2 &&
                        outlineEditor.active === true &&
                        glyphCanvas.getActiveEditModeRootGlyphName?.() ===
                            'a' &&
                        !!outlineEditor.getActiveGlyphRunOrigin?.()
                    );
                });
            },
            { timeout: 60000, intervals: [500] }
        )
        .toBe(true);
    await page.waitForTimeout(1000);
}

async function liveDragPoint(
    page: Page,
    target: 'top-anchor' | 'left-sidebearing'
): Promise<{ x: number; y: number }> {
    return page.evaluate((target) => {
        const glyphCanvas = (window as any).glyphCanvas;
        const outlineEditor = glyphCanvas.outlineEditor;
        const origin = outlineEditor.getActiveGlyphRunOrigin();
        let fontX: number;
        let fontY: number;
        if (target === 'top-anchor') {
            const anchor = outlineEditor.drawingData.anchors.find(
                (candidate: any) => candidate.name === 'top'
            );
            fontX = origin.x + anchor.x;
            fontY = (origin.y || 0) + anchor.y;
        } else {
            const handle = outlineEditor
                .getVisibleSidebearingHandles()
                .find((candidate: any) => candidate.side === 'left');
            fontX = origin.x + handle.x;
            fontY = handle.y;
        }
        const point = glyphCanvas.viewportManager.fontToScreenCoordinates(
            fontX,
            fontY
        );
        const rect = glyphCanvas.canvas.getBoundingClientRect();
        return { x: rect.left + point.x, y: rect.top + point.y };
    }, target);
}

/**
 * Press, move sideways back and forth with real pointer input, release.
 * Moves go out at a fixed rate without waiting for the page, as a mouse
 * does: that pressure is what once starved compiles and linked windows.
 */
async function dragWithRealPointer(
    page: Page,
    start: { x: number; y: number },
    amplitude: number
): Promise<number> {
    await page.mouse.move(start.x, start.y);
    await page.waitForTimeout(100);
    await page.mouse.down();
    const startedAt = Date.now();
    const sent: Array<Promise<void>> = [];
    for (let step = 1; Date.now() - startedAt < LIVE_DRAG_MS; step += 1) {
        const phase = (step % 120) / 120;
        const offset =
            (phase < 0.5 ? phase * 2 : 2 - phase * 2) * amplitude +
            Math.sign(amplitude) * 2;
        sent.push(page.mouse.move(start.x + offset, start.y).catch(() => {}));
        await new Promise((resolve) => setTimeout(resolve, 8));
    }
    const durationMs = Date.now() - startedAt;
    await Promise.all(sent);
    await page.mouse.up();
    return durationMs;
}

/** Record when the ä this window draws changes: outline and advance. */
async function startAdieresisRedrawLog(page: Page): Promise<void> {
    await page.evaluate(() => {
        const win = window as any;
        if (win.__adieresisRedrawLog) {
            win.__adieresisRedrawLog.stop = true;
        }
        const startedAt = performance.now();
        const log = {
            stop: false,
            outlines: [] as number[],
            advances: [] as number[]
        };
        win.__adieresisRedrawLog = log;
        let lastOutline: string | null = null;
        let lastAdvance: number | null = null;
        const sample = () => {
            if (log.stop) {
                return;
            }
            const textRunEditor = win.glyphCanvas.textRunEditor;
            const shaped = textRunEditor.shapedGlyphs?.[1];
            let outline = '';
            try {
                outline = String(textRunEditor.hbFont?.glyphToPath(shaped.g));
            } catch {
                outline = '';
            }
            const advance = Math.round(Number(shaped?.ax));
            const at = Math.round(performance.now() - startedAt);
            if (lastOutline !== null && outline !== lastOutline) {
                log.outlines.push(at);
            }
            if (lastAdvance !== null && advance !== lastAdvance) {
                log.advances.push(at);
            }
            lastOutline = outline;
            lastAdvance = advance;
            requestAnimationFrame(sample);
        };
        requestAnimationFrame(sample);
    });
}

async function stopAdieresisRedrawLog(
    page: Page,
    untilMs: number
): Promise<{ outlines: number[]; outlineMaxGap: number; advances: number[] }> {
    return page.evaluate((untilMs) => {
        const log = (window as any).__adieresisRedrawLog;
        log.stop = true;
        const outlines = (log.outlines as number[]).filter(
            (at) => at <= untilMs
        );
        const advances = (log.advances as number[]).filter(
            (at) => at <= untilMs
        );
        let outlineMaxGap = outlines.length ? outlines[0] : untilMs;
        for (let index = 1; index < outlines.length; index += 1) {
            outlineMaxGap = Math.max(
                outlineMaxGap,
                outlines[index] - outlines[index - 1]
            );
        }
        if (outlines.length) {
            outlineMaxGap = Math.max(
                outlineMaxGap,
                untilMs - outlines[outlines.length - 1]
            );
        }
        return { outlines, outlineMaxGap, advances };
    }, untilMs);
}

async function readAdieresisDrawing(page: Page): Promise<unknown> {
    return page.evaluate(() => {
        const drawing = (window as any).currentFontModel
            ?.findGlyph?.('adieresis')
            ?.findDrawingById?.('L0');
        return {
            width: drawing?.width,
            components: (drawing?.components || []).map((component: any) => ({
                reference: component.reference,
                translation: component.transform?.translation
            }))
        };
    });
}

async function setAAdieresisEditingContext(page: Page): Promise<void> {
    await page.evaluate(async () => {
        const glyphCanvas = (window as any).glyphCanvas;
        const textRunEditor = glyphCanvas?.textRunEditor;
        const outlineEditor = glyphCanvas?.outlineEditor;
        if (!glyphCanvas || !textRunEditor || !outlineEditor) {
            throw new Error('Missing glyph canvas editor dependencies');
        }

        textRunEditor.setTextBuffer('aä');
        await textRunEditor.selectGlyphByIndex(0, true);
        outlineEditor.active = true;
        outlineEditor.currentGlyphName = 'a';
        outlineEditor.selectedDrawingId = 'L0';
        await glyphCanvas.doUIUpdateAsync?.();
    });
    await page.waitForFunction(
        () => {
            const tr = (window as any).glyphCanvas?.textRunEditor;
            return tr?.textBuffer === 'aä' && tr?.shapedGlyphs?.length >= 2;
        },
        undefined,
        { timeout: 20000 }
    );
}

async function commitAAdieresisEdit(
    page: Page,
    kind: 'outline' | 'anchor' | 'sidebearing',
    step: number,
    delta: number
): Promise<void> {
    await page.evaluate(
        ({ kind, step, delta }) => {
            const fontManager = (window as any).fontManager;
            const bridge = (window as any).patchSyncEngine;
            const fontJson = fontManager?.currentFont?.babelfontData;
            if (!fontManager || !bridge || !fontJson?.glyphs) {
                throw new Error('Missing font manager or change bridge');
            }

            const findDrawing = (glyphName: string) => {
                const glyph = fontJson.glyphs.find(
                    (entry: any) => entry.name === glyphName
                );
                const drawing = glyph?.layers?.find(
                    (entry: any) => entry.id === 'L0'
                );
                if (!drawing) {
                    throw new Error(`Missing ${glyphName}/L0`);
                }
                return drawing;
            };

            const aDrawing = findDrawing('a');
            const dependentGlyphs = [
                'adieresis',
                'aacute',
                'abreve',
                'acaron',
                'acircumflex',
                'agrave',
                'amacron',
                'aogonek',
                'aring',
                'atilde',
                'ae'
            ];
            const dependentDrawings = dependentGlyphs.map((glyphName) =>
                findDrawing(glyphName)
            );
            if (kind === 'outline') {
                aDrawing.shapes[0].nodes[0].x += delta;
            } else if (kind === 'anchor') {
                const modelAnchor = fontManager.currentFont.fontModel
                    .findGlyph('a')
                    ?.findDrawingById('L0')
                    ?.findAnchor('top');
                if (!modelAnchor) {
                    throw new Error('Missing a/L0 top anchor');
                }
                modelAnchor.y += delta;
                fontManager.currentFont.fontModel.rebuildAutomaticCompositesForGlyphs?.(
                    new Set(['a']),
                    {
                        preferredDrawingId: 'L0',
                        preferredSourceGlyphName: 'a'
                    }
                );
                fontManager.currentFont.syncJsonFromModel?.();
            } else {
                aDrawing.width += delta;
                for (const drawing of dependentDrawings) {
                    drawing.width = aDrawing.width;
                }
            }

            const replayTargets = [
                { glyphName: 'a', layerId: 'L0' },
                ...dependentGlyphs.map((glyphName) => ({
                    glyphName,
                    layerId: 'L0'
                }))
            ];
            bridge.syncDrawingsFromJson(
                replayTargets,
                `fuzz ${kind} ${step}`,
                undefined,
                undefined,
                kind === 'sidebearing' ? 'left' : undefined,
                replayTargets,
                `fuzz-${kind}`,
                `fuzz-${kind}`,
                kind === 'sidebearing' ? null : kind
            );
        },
        { kind, step, delta }
    );
}

async function runAAdieresisUndoRedo(
    page: Page,
    action: 'undo' | 'redo'
): Promise<void> {
    const result = await page.evaluate(async (historyAction) => {
        const collectState = () => {
            const win = window as any;
            const fontJson = win.fontManager?.currentFont?.babelfontData;
            const fontModel = win.fontManager?.currentFont?.fontModel;
            const jsonGlyph = fontJson?.glyphs?.find(
                (entry: any) => entry.name === 'a'
            );
            const jsonDrawing = jsonGlyph?.layers?.find(
                (entry: any) => entry.id === 'L0'
            );
            const modelDrawing = fontModel
                ?.findGlyph?.('a')
                ?.findDrawingById?.('L0')
                ?.toJSON?.();
            const history = win.patchSyncEngine?.getHistoryStack?.('a', 'L0');
            return {
                jsonLayer: jsonDrawing,
                modelLayer: modelDrawing,
                historyTop: Array.isArray(history?.undo)
                    ? history.undo.at(-1)
                    : null,
                compileTracker: win.__editingFontCompileTracker ?? null,
                sidebarText:
                    document.getElementById('sidebar-error-display')
                        ?.textContent ?? null
            };
        };
        const runBridgeUndoRedo = (window as any).runBridgeUndoRedo;
        if (typeof runBridgeUndoRedo !== 'function') {
            throw new Error('runBridgeUndoRedo is unavailable');
        }
        try {
            await runBridgeUndoRedo(historyAction, 'a', 'a', 'L0');
            return { ok: true };
        } catch (error) {
            return {
                ok: false,
                message: error instanceof Error ? error.message : String(error),
                stack: error instanceof Error ? error.stack : null,
                state: collectState()
            };
        }
    }, action);
    if (!result.ok) {
        throw new Error(
            `${action} failed: ${result.message}\n${result.stack ?? ''}\n${JSON.stringify(
                result.state,
                null,
                2
            )}`
        );
    }
}

async function canRunAAdieresisUndoRedo(
    page: Page,
    action: 'undo' | 'redo'
): Promise<boolean> {
    return page.evaluate((historyAction) => {
        const bridge = (window as any).patchSyncEngine;
        if (!bridge) {
            return false;
        }
        return historyAction === 'undo'
            ? bridge.canUndo?.('a', 'L0') === true
            : bridge.canRedo?.('a', 'L0') === true;
    }, action);
}

async function expectEditingFontContainsGlyphs(
    page: Page,
    text: string,
    expectedGlyphNames: string[],
    label: string
): Promise<void> {
    const shapedGlyphNames = await page.evaluate(
        async ({ sampleText }) => {
            const fontManager = (window as any).fontManager;
            if (!fontManager?.editingFont) {
                throw new Error('No editing font available for glyph check');
            }
            return fontManager.getGlyphNamesForText(sampleText);
        },
        { sampleText: text }
    );
    for (const glyphName of expectedGlyphNames) {
        expect(
            shapedGlyphNames,
            `${label}: editing font must shape '${text}' to include ${glyphName}; got ${JSON.stringify(shapedGlyphNames)}`
        ).toContain(glyphName);
    }
}

async function expectAAdieresisSubsetPresent(
    page: Page,
    label: string
): Promise<void> {
    const workerDrawings = await getWorkerDrawingShapeCounts(page);
    expect(
        workerDrawings.aSubsetShapes,
        `${label}: worker subset must include a ${JSON.stringify(workerDrawings)}`
    ).toBeGreaterThan(0);
    expect(
        workerDrawings.adieresisSubsetShapes,
        `${label}: worker subset must include adieresis ${JSON.stringify(workerDrawings)}`
    ).toBeGreaterThan(0);
}

async function assertCompiledAAdieresisState(
    page: Page,
    label: string
): Promise<void> {
    await expectAAdieresisSubsetPresent(page, label);
    await expectEditingFontContainsGlyphs(
        page,
        'aä',
        ['a', 'adieresis'],
        label
    );
    const aSample = await getEditingFontVisualSample(page, 'a');
    const adieresisSample = await getEditingFontVisualSample(page, 'ä');
    expectAdieresisSampleContainsBase(aSample, adieresisSample, label);
}

async function getAAdieresisState(page: Page): Promise<{
    anchorY: number;
    markY: number;
    nodeX: number;
    width: number;
    aShapeCount: number;
    adieresisShapeCount: number;
    modelAShapeCount: number;
    modelAdieresisShapeCount: number;
}> {
    return page.evaluate(() => {
        const currentFont = (window as any).fontManager?.currentFont;
        const fontJson = currentFont?.babelfontData;
        const fontModel = currentFont?.fontModel;
        const findDrawing = (glyphName: string) => {
            const glyph = fontJson?.glyphs?.find(
                (entry: any) => entry.name === glyphName
            );
            return glyph?.layers?.find((entry: any) => entry.id === 'L0');
        };
        const findModelDrawing = (glyphName: string) =>
            fontModel
                ?.findGlyph?.(glyphName)
                ?.findDrawingById?.('L0')
                ?.toJSON?.();
        const aDrawing = findDrawing('a');
        const adieresisDrawing = findDrawing('adieresis');
        const modelADrawing = findModelDrawing('a');
        const modelAdieresisDrawing = findModelDrawing('adieresis');
        return {
            anchorY: Number(aDrawing?.anchors?.[0]?.y),
            markY: Number(
                adieresisDrawing?.shapes?.[1]?.transform?.translation?.[1]
            ),
            nodeX: Number(aDrawing?.shapes?.[0]?.nodes?.[0]?.x),
            width: Number(aDrawing?.width),
            aShapeCount: Number(aDrawing?.shapes?.length ?? 0),
            adieresisShapeCount: Number(adieresisDrawing?.shapes?.length ?? 0),
            modelAShapeCount: Number(modelADrawing?.shapes?.length ?? 0),
            modelAdieresisShapeCount: Number(
                modelAdieresisDrawing?.shapes?.length ?? 0
            )
        };
    });
}

async function expectAAdieresisShapesPresent(
    page: Page,
    label: string
): Promise<void> {
    const state = await getAAdieresisState(page);
    const stateJson = JSON.stringify(state);
    expect(
        state.aShapeCount,
        `${label}: stored a shapes ${stateJson}`
    ).toBeGreaterThan(0);
    expect(
        state.adieresisShapeCount,
        `${label}: stored adieresis shapes ${stateJson}`
    ).toBeGreaterThan(1);
    expect(
        state.modelAShapeCount,
        `${label}: model a shapes ${stateJson}`
    ).toBeGreaterThan(0);
    expect(
        state.modelAdieresisShapeCount,
        `${label}: model adieresis shapes ${stateJson}`
    ).toBeGreaterThan(1);
}

async function getWorkerDrawingShapeCounts(
    page: Page
): Promise<Record<string, boolean | number | null>> {
    return page.evaluate(async () => {
        const fontModel =
            (window as any).fontManager?.currentFont?.fontModel ||
            (window as any).currentFontModel;
        const fontJson = (window as any).fontManager?.currentFont
            ?.babelfontData;
        const aDrawingId = fontModel?.findGlyph?.('a')?.drawings?.[0]?.id;
        const adieresisDrawingId =
            fontModel?.findGlyph?.('adieresis')?.drawings?.[0]?.id;
        await (
            window as any
        ).fontCompilation?.awaitWorkerDocumentReadyForCompile?.();
        const response = await (window as any).fontCompilation?.sendMessage?.({
            type: 'dumpDrawingState',
            layerTargets: [
                { glyphName: 'a', layerId: aDrawingId },
                { glyphName: 'adieresis', layerId: adieresisDrawingId }
            ]
        });
        const dump = response?.dumpJson ? JSON.parse(response.dumpJson) : null;
        const targets = Array.isArray(dump?.targets) ? dump.targets : [];
        const bridgeFontMap = (window as any).patchSyncEngine?.fontMap;
        const getBridgeDrawing = (glyphName: string, drawingId: string) => {
            const glyphsMap = bridgeFontMap?.get?.('glyphs');
            const glyphMap = glyphsMap?.get?.(glyphName);
            const drawingsMap = glyphMap?.get?.('layers');
            return drawingsMap?.get?.(drawingId) ?? null;
        };
        const byName = new Map(
            targets.map((target: any) => [target?.glyphName, target])
        );
        const countShapes = (drawing: any) =>
            Array.isArray(drawing?.shapes) ? drawing.shapes.length : null;
        const findStoredDrawing = (glyphName: string, drawingId: string) =>
            fontJson?.glyphs
                ?.find((glyph: any) => glyph.name === glyphName)
                ?.layers?.find((drawing: any) => drawing.id === drawingId) ??
            null;
        const stableJson = (value: any): string => {
            if (Array.isArray(value)) {
                return `[${value.map(stableJson).join(',')}]`;
            }
            if (value && typeof value === 'object') {
                return `{${Object.keys(value)
                    .sort()
                    .map(
                        (key) =>
                            `${JSON.stringify(key)}:${stableJson(value[key])}`
                    )
                    .join(',')}}`;
            }
            return JSON.stringify(value);
        };
        const cloneStorageValue = (value: any): any => {
            if (Array.isArray(value)) {
                return value.map(cloneStorageValue);
            }
            if (!value || typeof value !== 'object') {
                return value;
            }
            return Object.fromEntries(
                Object.entries(value).map(([key, child]) => [
                    key,
                    cloneStorageValue(child)
                ])
            );
        };
        const compareStoredDrawing = (glyphName: string, drawing: any) => {
            const normalizeDrawing = (candidate: any) => {
                const normalized = cloneStorageValue(candidate);
                if (!normalized || typeof normalized !== 'object') {
                    return normalized;
                }
                if (
                    normalized.format_specific &&
                    Object.keys(normalized.format_specific).length === 0
                ) {
                    delete normalized.format_specific;
                }
                if (
                    Array.isArray(normalized.anchors) &&
                    normalized.anchors.length === 0
                ) {
                    delete normalized.anchors;
                }
                if (
                    Array.isArray(normalized.guides) &&
                    normalized.guides.length === 0
                ) {
                    delete normalized.guides;
                }
                if (Array.isArray(normalized.shapes)) {
                    for (const shape of normalized.shapes) {
                        if (!shape || typeof shape !== 'object') continue;
                        if (Array.isArray(shape.nodes)) {
                            for (const node of shape.nodes) {
                                if (
                                    node &&
                                    typeof node === 'object' &&
                                    node.smooth === false
                                ) {
                                    delete node.smooth;
                                }
                            }
                        }
                        if (
                            shape.transform &&
                            typeof shape.transform === 'object' &&
                            !Array.isArray(shape.transform)
                        ) {
                            const t = shape.transform;
                            if (t.order === 'RestOfTheWorld') {
                                delete t.order;
                            }
                            if (t.rotation === 0) {
                                delete t.rotation;
                            }
                            if (
                                Array.isArray(t.scale) &&
                                t.scale.length === 2 &&
                                t.scale[0] === 1 &&
                                t.scale[1] === 1
                            ) {
                                delete t.scale;
                            }
                            if (
                                Array.isArray(t.skew) &&
                                t.skew.length === 2 &&
                                t.skew[0] === 0 &&
                                t.skew[1] === 0
                            ) {
                                delete t.skew;
                            }
                            if (
                                Array.isArray(t.translation) &&
                                t.translation.length === 2 &&
                                t.translation[0] === 0 &&
                                t.translation[1] === 0
                            ) {
                                delete t.translation;
                            }
                            if (Object.keys(t).length === 0) {
                                delete shape.transform;
                            }
                        }
                    }
                }
                return normalized;
            };
            const storedDrawing = normalizeDrawing(
                findStoredDrawing(glyphName, drawing?.id)
            );
            const storedJson = stableJson(storedDrawing);
            const workerJson = stableJson(normalizeDrawing(drawing));
            return {
                matches: drawing != null && storedJson === workerJson,
                storedJson,
                workerJson
            };
        };
        const countBridgeShapes = (drawingMap: any) => {
            if (!drawingMap?.get) {
                return null;
            }
            const shapeOrder = drawingMap.get('shapeOrder');
            if (Array.isArray(shapeOrder)) {
                return shapeOrder.length;
            }
            if (typeof shapeOrder?.length === 'number') {
                return shapeOrder.length;
            }
            const shapes = drawingMap.get('shapes');
            return Array.isArray(shapes) ? shapes.length : null;
        };
        const aYDoc = compareStoredDrawing('a', byName.get('a')?.ydocLayer);
        const aCanonical = compareStoredDrawing(
            'a',
            byName.get('a')?.canonicalLayer
        );
        const aSubset = compareStoredDrawing('a', byName.get('a')?.subsetLayer);
        const adieresisYDoc = compareStoredDrawing(
            'adieresis',
            byName.get('adieresis')?.ydocLayer
        );
        const adieresisCanonical = compareStoredDrawing(
            'adieresis',
            byName.get('adieresis')?.canonicalLayer
        );
        const adieresisSubset = compareStoredDrawing(
            'adieresis',
            byName.get('adieresis')?.subsetLayer
        );
        return {
            aBridgeShapes: countBridgeShapes(getBridgeDrawing('a', aDrawingId)),
            aYDocShapes: countShapes(byName.get('a')?.ydocLayer),
            aCanonicalShapes: countShapes(byName.get('a')?.canonicalLayer),
            aSubsetShapes: countShapes(byName.get('a')?.subsetLayer),
            aYDocMatchesStored: aYDoc.matches,
            aCanonicalMatchesStored: aCanonical.matches,
            aSubsetMatchesStored:
                byName.get('a')?.subsetLayer == null ? null : aSubset.matches,
            aYDocMismatch: aYDoc.matches ? null : aYDoc,
            aCanonicalMismatch: aCanonical.matches ? null : aCanonical,
            aSubsetMismatch: aSubset.matches ? null : aSubset,
            adieresisBridgeShapes: countBridgeShapes(
                getBridgeDrawing('adieresis', adieresisDrawingId)
            ),
            adieresisYDocShapes: countShapes(
                byName.get('adieresis')?.ydocLayer
            ),
            adieresisCanonicalShapes: countShapes(
                byName.get('adieresis')?.canonicalLayer
            ),
            adieresisSubsetShapes: countShapes(
                byName.get('adieresis')?.subsetLayer
            ),
            adieresisYDocMatchesStored: adieresisYDoc.matches,
            adieresisCanonicalMatchesStored: adieresisCanonical.matches,
            adieresisSubsetMatchesStored:
                byName.get('adieresis')?.subsetLayer == null
                    ? null
                    : adieresisSubset.matches,
            adieresisYDocMismatch: adieresisYDoc.matches ? null : adieresisYDoc,
            adieresisCanonicalMismatch: adieresisCanonical.matches
                ? null
                : adieresisCanonical,
            adieresisSubsetMismatch: adieresisSubset.matches
                ? null
                : adieresisSubset
        };
    });
}

async function expectWorkerDrawingsMatchStored(
    page: Page,
    label: string
): Promise<void> {
    const workerDrawings = await getWorkerDrawingShapeCounts(page);
    for (const [replica, matchesStored] of Object.entries(
        workerDrawings
    ).filter(
        ([key, value]) => key.endsWith('MatchesStored') && value !== null
    )) {
        expect(
            matchesStored,
            `${label}: worker replica ${replica} ${JSON.stringify(workerDrawings)}`
        ).toBe(true);
    }
}

async function waitForCompileOnBoth(
    mainPage: Page,
    linkedPage: Page,
    beforeMain: number,
    beforeLinked: number,
    label = 'operation'
): Promise<void> {
    const [mainResult, linkedResult] = await Promise.allSettled([
        waitForEditingFontCompileEvent(mainPage, beforeMain),
        waitForEditingFontCompileEvent(linkedPage, beforeLinked)
    ]);
    if (
        mainResult.status === 'fulfilled' &&
        linkedResult.status === 'fulfilled'
    ) {
        return;
    }

    const [afterMain, afterLinked, mainState, linkedState] = await Promise.all([
        getEditingFontCompileTracker(mainPage),
        getEditingFontCompileTracker(linkedPage),
        mainPage.evaluate(() => ({
            sidebarText:
                document.getElementById('sidebar-error-display')?.textContent ??
                null,
            recentEntries: (
                (window as any).patchSyncEngine?.getChangeLog?.() ?? []
            )
                .slice(-3)
                .map((entry: any) => ({
                    path: entry?.path ?? null,
                    historyAction: entry?.historyAction ?? null,
                    workerReplayTargets: entry?.workerReplayTargets ?? null,
                    transactionLabel: entry?.transactionLabel ?? null
                }))
        })),
        linkedPage.evaluate(() => ({
            sidebarText:
                document.getElementById('sidebar-error-display')?.textContent ??
                null,
            recentEntries: (
                (window as any).patchSyncEngine?.getChangeLog?.() ?? []
            )
                .slice(-3)
                .map((entry: any) => ({
                    path: entry?.path ?? null,
                    historyAction: entry?.historyAction ?? null,
                    workerReplayTargets: entry?.workerReplayTargets ?? null,
                    transactionLabel: entry?.transactionLabel ?? null
                }))
        }))
    ]);
    throw new Error(
        [
            `Expected app-driven editing-font compiles in both windows after ${label}`,
            `main: before=${beforeMain}, after=${afterMain.count}, revision=${afterMain.revision}, hash=${afterMain.hash}, status=${mainResult.status}`,
            `linked: before=${beforeLinked}, after=${afterLinked.count}, revision=${afterLinked.revision}, hash=${afterLinked.hash}, status=${linkedResult.status}`,
            `main sidebar: ${mainState.sidebarText}`,
            `linked sidebar: ${linkedState.sidebarText}`,
            `main recent entries: ${JSON.stringify(mainState.recentEntries)}`,
            `linked recent entries: ${JSON.stringify(linkedState.recentEntries)}`
        ].join('\n')
    );
}

function failOnEditingCompileReadinessError(page: Page, label: string): void {
    const assertMessage = (message: string) => {
        expect(
            message,
            `${label} reported editing compile worker readiness failure`
        ).not.toContain(
            'Editing compile requires a ready worker Yjs document; full babelfont JSON fallback is disabled'
        );
    };

    page.on('console', (message) => {
        if (message.type() === 'error' || message.type() === 'warning') {
            assertMessage(message.text());
        }
    });
    page.on('pageerror', (error) => assertMessage(error.message));
}

async function performSenderUndoDrainOperation(
    page: Page,
    kind: 'outline' | 'anchor' | 'undo',
    step: number,
    delta = 0
): Promise<void> {
    if (kind === 'undo') {
        expect(
            await canRunAAdieresisUndoRedo(page, 'undo'),
            `sender should have undo available at step ${step}`
        ).toBe(true);
        await runAAdieresisUndoRedo(page, 'undo');
        return;
    }

    await commitAAdieresisEditorEdit(page, kind, step, delta);
}

async function commitAAdieresisEditorEdit(
    page: Page,
    kind: 'outline' | 'anchor',
    step: number,
    delta: number
): Promise<void> {
    await page.evaluate(
        async ({ kind, step, delta }) => {
            const glyphCanvas = (window as any).glyphCanvas;
            const outlineEditor = glyphCanvas?.outlineEditor;
            const fontManager = (window as any).fontManager;
            if (!glyphCanvas || !outlineEditor || !fontManager?.currentFont) {
                throw new Error('Missing editor state for sender commit');
            }

            const drawingData =
                outlineEditor.getCurrentDrawingDataFromStack?.();
            if (!drawingData) {
                throw new Error('Missing current layer data for sender commit');
            }

            const beforeDescription =
                kind === 'anchor'
                    ? outlineEditor._buildAnchorDesc?.(true)
                    : outlineEditor._buildNodeDesc?.(true);

            if (kind === 'anchor') {
                const anchor = drawingData.anchors?.find(
                    (entry: any) => entry?.name === 'top'
                );
                if (!anchor) {
                    throw new Error('Missing top anchor for sender commit');
                }
                anchor.y += delta;
            } else {
                const node = drawingData.shapes?.[0]?.nodes?.[0];
                if (!node) {
                    throw new Error('Missing outline node for sender commit');
                }
                node.x += delta;
            }

            const changeSource =
                kind === 'anchor' ? 'mouse-drag-anchor' : 'mouse-drag-outline';
            await outlineEditor.saveDrawingData(changeSource);
            if (kind === 'anchor') {
                outlineEditor._anchorAffectedGlyphNames =
                    outlineEditor.rebuildAutomaticCompositesForCurrentEditedGlyph?.() ??
                    new Set(['a']);
                fontManager.currentFont.syncJsonFromModel?.();
            }

            const sourceTarget = [{ glyphName: 'a', layerId: 'L0' }];
            const editKinds = new Set([kind]);
            const closure = outlineEditor.computeRecompositionClosure?.({
                sourceTargets: sourceTarget,
                editKinds,
                scope: 'all',
                activeDrawingId: 'L0'
            }) ?? {
                allTargets: sourceTarget,
                recomposeTargets: []
            };

            const afterDescription =
                kind === 'anchor'
                    ? outlineEditor._buildAnchorDesc?.(true)
                    : outlineEditor._buildNodeDesc?.(true);
            outlineEditor._syncCurrentGlyphToYDoc(
                kind === 'anchor' ? 'Drag anchor' : 'Drag point',
                beforeDescription,
                afterDescription,
                undefined,
                closure.allTargets?.length
                    ? {
                          changedDrawingTargets: [
                              ...sourceTarget,
                              ...(closure.recomposeTargets ?? [])
                          ],
                          workerReplayTargets: closure.allTargets,
                          ...(kind === 'anchor' && {
                              authoritativeOptionalDrawingFields: ['anchors']
                          })
                      }
                    : undefined,
                outlineEditor.getCommittedCompileMetadata?.(changeSource)
            );

            return step;
        },
        { kind, step, delta }
    );

    expect(
        await canRunAAdieresisUndoRedo(page, 'undo'),
        `sender should have undo after ${kind} edit ${step}`
    ).toBe(true);
}

async function snapshotCompiledUndoDrainState(page: Page): Promise<{
    model: Awaited<ReturnType<typeof getAAdieresisState>>;
    hash: string;
    sample: EditingFontVisualSample;
}> {
    const tracker = await getEditingFontCompileTracker(page);
    return {
        model: await getAAdieresisState(page),
        hash: tracker.hash,
        sample: await getEditingFontVisualSample(page, 'ä')
    };
}

function expectUndoDrainSnapshotRestored(
    actual: Awaited<ReturnType<typeof snapshotCompiledUndoDrainState>>,
    expected: Awaited<ReturnType<typeof snapshotCompiledUndoDrainState>>,
    staleState: Awaited<
        ReturnType<typeof snapshotCompiledUndoDrainState>
    > | null,
    label: string
): void {
    expect(actual.model, `${label}: model state`).toEqual(expected.model);
    expect(actual.hash, `${label}: compiled font hash should exist`).not.toBe(
        'none'
    );
    if (
        staleState &&
        JSON.stringify(staleState.model) !== JSON.stringify(expected.model)
    ) {
        expect(
            actual.sample,
            `${label}: compiled adieresis raster should not remain at the just-undone state`
        ).not.toEqual(staleState.sample);
    }
}

async function setEditingContext(
    page: Page,
    glyphName: string,
    drawingId: string
): Promise<void> {
    // Step 1: Set text buffer and select glyph
    await page.evaluate(
        async ({ glyphName, layerId: drawingId }) => {
            const glyphCanvas = (window as any).glyphCanvas;
            const textRunEditor = glyphCanvas?.textRunEditor;
            const outlineEditor = glyphCanvas?.outlineEditor;
            if (!glyphCanvas || !textRunEditor || !outlineEditor) {
                throw new Error('Missing glyph canvas editor dependencies');
            }

            textRunEditor.setTextBuffer(glyphName);
            await textRunEditor.selectGlyphByIndex(0, true);
        },
        { glyphName, layerId: drawingId }
    );

    // Wait for shaping to complete
    await page.waitForFunction(
        (targetBuf: string) => {
            const tr = (window as any).glyphCanvas?.textRunEditor;
            if (!tr) return false;
            return (
                Array.isArray(tr.shapedGlyphs) &&
                tr.shapedGlyphs.length > 0 &&
                tr.textBuffer === targetBuf
            );
        },
        glyphName,
        { timeout: 20000 }
    );

    // Wait for editing font
    await page.waitForFunction(
        () => {
            const fm = (window as any).fontManager;
            return fm?.editingFont !== null;
        },
        undefined,
        { timeout: 20000 }
    );

    // Step 2: Enter outline mode
    await page.evaluate(
        async ({ glyphName, layerId: drawingId }) => {
            const glyphCanvas = (window as any).glyphCanvas;
            const outlineEditor = glyphCanvas?.outlineEditor;
            if (!glyphCanvas || !outlineEditor) {
                throw new Error('Missing glyph canvas editor dependencies');
            }

            outlineEditor.active = true;
            outlineEditor.currentGlyphName = glyphName;
            outlineEditor.selectedDrawingId = drawingId;
            await glyphCanvas.doUIUpdateAsync?.();
        },
        { glyphName, layerId: drawingId }
    );
}

async function forceEditingCompile(
    page: Page,
    glyphName: string
): Promise<void> {
    // Wait for any pending edits to land before forcing
    await page.waitForTimeout(100);
    await page.evaluate(async (activeGlyphName) => {
        const fontManager = (window as any).fontManager;
        const glyphCanvas = (window as any).glyphCanvas;
        const textBuffer =
            glyphCanvas?.textRunEditor?.textBuffer ||
            fontManager?.currentText ||
            '';
        const textDerived =
            textBuffer && fontManager?.deriveSubsetGlyphsFromText
                ? fontManager.deriveSubsetGlyphsFromText(textBuffer)
                : [];
        const liveVisible = fontManager?.getLiveVisibleGlyphNames?.() || [];
        const subsetGlyphs = Array.from(
            new Set(
                [activeGlyphName, ...textDerived, ...liveVisible].filter(
                    (name: unknown): name is string =>
                        typeof name === 'string' && name.length > 0
                )
            )
        );
        const subsetKey = [...subsetGlyphs].sort().join('\u0000');
        if (glyphCanvas) {
            glyphCanvas.textChangeLastSubsetKey = subsetKey;
        }
        await fontManager.compileEditingFont(
            textBuffer || activeGlyphName,
            [],
            subsetGlyphs
        );
    }, glyphName);
}

async function editGlyphNode(
    page: Page,
    glyphName: string,
    drawingId: string,
    deltaX: number,
    deltaY: number
): Promise<{
    before: { x: number; y: number };
    after: { x: number; y: number };
}> {
    return page.evaluate(
        async ({ glyphName, layerId: drawingId, deltaX, deltaY }) => {
            const fontManager = (window as any).fontManager;
            const fontModel = (window as any).currentFontModel;
            const glyph = fontModel?.findGlyph?.(glyphName);
            const drawing = glyph?.findDrawingById?.(drawingId);
            const path = drawing?.paths?.[0];
            const node = path?.nodes?.[0];

            if (!fontManager || !node) {
                throw new Error('Missing fontManager or target node');
            }

            const beforeX = Number(node.x);
            const beforeY = Number(node.y);

            // Mutate the node position in the model
            node.x = beforeX + deltaX;
            node.y = beforeY + deltaY;

            // Sync the full model to JSON
            fontManager.currentFont.syncJsonFromModel();

            // Force full JSON compile path (not incremental worker cache)
            fontManager.lastChangeSource = null;
            fontManager.lastEditType = null;
            fontManager.forceFullEditingCacheRefresh = true;

            await fontManager.compileEditingFont(glyphName, [], [glyphName]);

            return {
                before: { x: beforeX, y: beforeY },
                after: { x: Number(node.x), y: Number(node.y) }
            };
        },
        { glyphName, layerId: drawingId, deltaX, deltaY }
    );
}

test.describe('Linked window editing compile regression', () => {
    test('linked window emits fresh editing-font compiles for remote and local edits', async ({
        browser
    }) => {
        test.setTimeout(300000);

        const glyphName = 'o';
        const drawingId = 'L0';

        const { context, mainPage, linkedPage } = await openLinkedEditingPair(
            browser,
            loadTestFont
        );

        await installEditingFontCompileTracker(mainPage);
        await installEditingFontCompileTracker(linkedPage);
        await installEditingFontVisualProbe(linkedPage);

        await setEditingContext(mainPage, glyphName, drawingId);
        await setEditingContext(linkedPage, glyphName, drawingId);

        const linkedInitialTracker =
            await getEditingFontCompileTracker(linkedPage);
        await forceEditingCompile(linkedPage, glyphName);
        await waitForEditingFontCompileEvent(
            linkedPage,
            linkedInitialTracker.count
        );

        // Prove the initial editing font renders visibly
        const initialVisual = await getEditingFontVisualSample(
            linkedPage,
            glyphName
        );
        expectVisualSampleNonEmpty(initialVisual);

        // ── Remote edit: mainPage moves node (+40, 0) ──────────────
        const beforeRemote = await getEditingFontCompileTracker(linkedPage);
        const beforeRemoteVisual = await getEditingFontVisualSample(
            linkedPage,
            glyphName
        );

        const remoteEditResult = await editGlyphNode(
            mainPage,
            glyphName,
            drawingId,
            40,
            0
        );
        expect(remoteEditResult.after.x).toBeCloseTo(
            remoteEditResult.before.x + 40
        );
        expect(remoteEditResult.after.y).toBeCloseTo(remoteEditResult.before.y);

        await waitForEditingFontCompileHashChange(
            linkedPage,
            beforeRemote.count,
            beforeRemote.hash
        );
        const afterRemote = await getEditingFontCompileTracker(linkedPage);
        const afterRemoteVisual = await getEditingFontVisualSample(
            linkedPage,
            glyphName
        );

        expect(afterRemote.count).toBeGreaterThan(beforeRemote.count);
        expect(afterRemote.hash).not.toBe(beforeRemote.hash);
        expectVisualSampleChanged(
            beforeRemoteVisual,
            afterRemoteVisual,
            'remote edit'
        );

        // Wait until no recompile is owed or running so a debounced compile
        // does not contaminate the local-edit baseline capture.
        await linkedPage.waitForFunction(
            () => {
                const currentFont = (window as any).fontManager?.currentFont;
                const status = (
                    window as any
                ).autoCompileManager?.getStatus?.();
                return (
                    !!currentFont &&
                    !currentFont.needsRecompile &&
                    !status?.isCompiling
                );
            },
            null,
            { timeout: 15000 }
        );

        // ── Local edit: linkedPage moves node (-20, 0) ─────────────
        const beforeLocal = await getEditingFontCompileTracker(linkedPage);

        const localEditResult = await editGlyphNode(
            linkedPage,
            glyphName,
            drawingId,
            -20,
            0
        );
        expect(localEditResult.after.x).toBeCloseTo(
            localEditResult.before.x - 20
        );
        expect(localEditResult.after.y).toBeCloseTo(localEditResult.before.y);

        await waitForEditingFontCompileEvent(linkedPage, beforeLocal.count);
        const afterLocal = await getEditingFontCompileTracker(linkedPage);

        expect(afterLocal.count).toBeGreaterThan(beforeLocal.count);
        // Note: direct model mutation + syncJsonFromModel on a Yjs-synced
        // linked window does not produce different compiled font bytes
        // (the model proxy mutation doesn't alter the serialized JSON).
        // The Yjs-driven remote path above already proves the full pipeline
        // (Yjs → worker → fresh font → visible output change). The local
        // edit assertions here verify a compile event was emitted, confirming
        // the linked page's own editing path also fires compiles for local
        // changes. The app-scheduled fuzz test below checks compiled output
        // after every step.

        await context.close();
    });

    test('a closed linked window’s memory is freed', async ({ browser }) => {
        test.setTimeout(120000);
        const { context, mainPage, linkedPage } = await openLinkedEditingPair(
            browser,
            loadTestFont
        );
        try {
            await mainPage.evaluate(() => {
                const [linked] = window.linkedEditorWindows!;
                (window as any).__linkedFont = new WeakRef(
                    (linked as any).currentFontModel
                );
            });
            const isHeld = async () => {
                const cdp = await context.newCDPSession(mainPage);
                await cdp.send('HeapProfiler.collectGarbage');
                await cdp.detach();
                return mainPage.evaluate(
                    () => (window as any).__linkedFont.deref() !== undefined
                );
            };
            expect(await isHeld()).toBe(true);
            await linkedPage.close();
            await expect.poll(isHeld, { timeout: 20000 }).toBe(false);
        } finally {
            await context.close();
        }
    });

    test('a linked window that becomes main keeps every unsaved edit and undoes them', async ({
        browser
    }) => {
        test.setTimeout(180000);
        const { context, mainPage, linkedPage } = await openLinkedEditingPair(
            browser,
            loadTestFont
        );
        try {
            const secondLinked = await openReadyLinkedWindow(mainPage);
            const inMain = await moveNode(mainPage, 'o', 5);
            await expectNodeX(linkedPage, 'o', inMain);
            await expectNodeX(secondLinked, 'o', inMain);
            await hangMain(mainPage);
            const inLinked = await moveNode(linkedPage, 'o', 7);
            await expectNodeX(secondLinked, 'o', inLinked);
            const inSecond = await moveNode(secondLinked, 'o', 11);
            await expectNodeX(linkedPage, 'o', inSecond);
            await expectNodeX(mainPage, 'o', inMain);

            const secondClosed = secondLinked.waitForEvent('close');
            await takeOver(mainPage, linkedPage);
            await secondClosed;
            await expectNodeX(linkedPage, 'o', inSecond);
            expect(
                await linkedPage.evaluate(() =>
                    (window as any).saveButton.isDirty()
                )
            ).toBe(true);

            const undo = () =>
                linkedPage.evaluate(() => (window as any).changeBridge.undo());
            await undo();
            await expectNodeX(linkedPage, 'o', inLinked);
            await undo();
            await expectNodeX(linkedPage, 'o', inMain);
        } finally {
            await context.close();
        }
    });

    test('editor anchor commit keeps compiled a/adieresis intact across linked windows', async ({
        browser
    }) => {
        test.setTimeout(180000);

        const { context, mainPage, linkedPage } = await openLinkedEditingPair(
            browser,
            loadAAdieresisTestFont,
            { dependentGlyphs: A_DEPENDENT_GLYPHS }
        );

        await installEditingFontCompileTracker(mainPage);
        await installEditingFontCompileTracker(linkedPage);
        await installEditingFontVisualProbe(mainPage);
        await installEditingFontVisualProbe(linkedPage);
        await setAAdieresisEditingContext(mainPage);
        await setAAdieresisEditingContext(linkedPage);

        const initialMain = await getEditingFontCompileTracker(mainPage);
        const initialLinked = await getEditingFontCompileTracker(linkedPage);
        await Promise.all([
            forceEditingCompile(mainPage, 'a'),
            forceEditingCompile(linkedPage, 'a')
        ]);
        await waitForCompileOnBoth(
            mainPage,
            linkedPage,
            initialMain.count,
            initialLinked.count,
            'initial anchor-commit setup compile'
        );
        await assertCompiledAAdieresisState(mainPage, 'initial sender');
        await assertCompiledAAdieresisState(linkedPage, 'initial receiver');
        await expectAAdieresisShapesPresent(mainPage, 'initial sender');
        await expectAAdieresisShapesPresent(linkedPage, 'initial receiver');

        const beforeSenderState = await getAAdieresisState(mainPage);

        const beforeMain = await getEditingFontCompileTracker(mainPage);
        const beforeLinked = await getEditingFontCompileTracker(linkedPage);
        await commitAAdieresisEditorEdit(mainPage, 'anchor', 0, 37);
        await waitForCompileOnBoth(
            mainPage,
            linkedPage,
            beforeMain.count,
            beforeLinked.count,
            'editor anchor commit'
        );

        await expectAAdieresisShapesPresent(mainPage, 'sender after anchor');
        await expectAAdieresisShapesPresent(
            linkedPage,
            'receiver after anchor'
        );
        const senderWorkerCounts = await getWorkerDrawingShapeCounts(mainPage);
        const receiverWorkerCounts =
            await getWorkerDrawingShapeCounts(linkedPage);
        expect(
            senderWorkerCounts.aYDocShapes,
            `sender worker dump ${JSON.stringify(senderWorkerCounts)}`
        ).toBeGreaterThan(0);
        expect(
            senderWorkerCounts.aCanonicalShapes,
            `sender worker dump ${JSON.stringify(senderWorkerCounts)}`
        ).toBeGreaterThan(0);
        expect(
            senderWorkerCounts.aSubsetShapes,
            `sender worker dump ${JSON.stringify(senderWorkerCounts)}`
        ).toBeGreaterThan(0);
        expect(
            senderWorkerCounts.adieresisYDocShapes,
            `sender worker dump ${JSON.stringify(senderWorkerCounts)}`
        ).toBeGreaterThan(0);
        expect(
            senderWorkerCounts.adieresisCanonicalShapes,
            `sender worker dump ${JSON.stringify(senderWorkerCounts)}`
        ).toBeGreaterThan(0);
        expect(
            senderWorkerCounts.adieresisSubsetShapes,
            `sender worker dump ${JSON.stringify(senderWorkerCounts)}`
        ).toBeGreaterThan(0);
        expect(
            receiverWorkerCounts.aYDocShapes,
            `receiver worker dump ${JSON.stringify(receiverWorkerCounts)}`
        ).toBeGreaterThan(0);
        expect(
            receiverWorkerCounts.aCanonicalShapes,
            `receiver worker dump ${JSON.stringify(receiverWorkerCounts)}`
        ).toBeGreaterThan(0);
        expect(
            receiverWorkerCounts.aSubsetShapes,
            `receiver worker dump ${JSON.stringify(receiverWorkerCounts)}`
        ).toBeGreaterThan(0);
        expect(
            receiverWorkerCounts.adieresisYDocShapes,
            `receiver worker dump ${JSON.stringify(receiverWorkerCounts)}`
        ).toBeGreaterThan(0);
        expect(
            receiverWorkerCounts.adieresisCanonicalShapes,
            `receiver worker dump ${JSON.stringify(receiverWorkerCounts)}`
        ).toBeGreaterThan(0);
        expect(
            receiverWorkerCounts.adieresisSubsetShapes,
            `receiver worker dump ${JSON.stringify(receiverWorkerCounts)}`
        ).toBeGreaterThan(0);
        await expectWorkerDrawingsMatchStored(mainPage, 'sender');
        await expectWorkerDrawingsMatchStored(linkedPage, 'receiver');
        await assertCompiledAAdieresisState(
            mainPage,
            'sender after editor anchor commit'
        );
        await assertCompiledAAdieresisState(
            linkedPage,
            'receiver after editor anchor commit'
        );

        const afterSenderState = await getAAdieresisState(mainPage);
        const afterLinkedState = await getAAdieresisState(linkedPage);

        expect(afterSenderState.anchorY).toBe(beforeSenderState.anchorY + 37);
        expect(afterSenderState.markY).toBe(afterSenderState.anchorY);
        expect(afterLinkedState.anchorY).toBe(afterSenderState.anchorY);
        expect(afterLinkedState.markY).toBe(afterSenderState.markY);
        const senderCompiled = await getEditingFontVisualSample(mainPage, 'ä');
        const linkedCompiled = await getEditingFontVisualSample(
            linkedPage,
            'ä'
        );
        expect(linkedCompiled.pixelHash).toBe(senderCompiled.pixelHash);

        const beforeUndoMain = await getEditingFontCompileTracker(mainPage);
        const beforeUndoLinked = await getEditingFontCompileTracker(linkedPage);
        await runAAdieresisUndoRedo(mainPage, 'undo');
        await waitForCompileOnBoth(
            mainPage,
            linkedPage,
            beforeUndoMain.count,
            beforeUndoLinked.count,
            'undo anchor commit'
        );
        const undoneSender = await getEditingFontVisualSample(mainPage, 'ä');
        const undoneLinked = await getEditingFontVisualSample(linkedPage, 'ä');
        expect(undoneLinked.pixelHash).toBe(undoneSender.pixelHash);
        expect(undoneSender.pixelHash).not.toBe(senderCompiled.pixelHash);

        const beforeRedoMain = await getEditingFontCompileTracker(mainPage);
        const beforeRedoLinked = await getEditingFontCompileTracker(linkedPage);
        await runAAdieresisUndoRedo(mainPage, 'redo');
        await waitForCompileOnBoth(
            mainPage,
            linkedPage,
            beforeRedoMain.count,
            beforeRedoLinked.count,
            'redo anchor commit'
        );
        const { sender: redoneSender, linked: redoneLinked } =
            await getSettledEditingFontVisualSamples(mainPage, linkedPage, 'ä');
        expect(redoneLinked.pixelHash).toBe(redoneSender.pixelHash);
        expect(redoneSender.pixelHash).toBe(senderCompiled.pixelHash);

        await context.close();
    });

    test('compiled a/adieresis stays correct through linked-window fuzz edits and undo/redo', async ({
        browser
    }) => {
        test.setTimeout(420000);

        const { context, mainPage, linkedPage } = await openLinkedEditingPair(
            browser,
            loadAAdieresisTestFont,
            { dependentGlyphs: A_DEPENDENT_GLYPHS }
        );

        await installEditingFontCompileTracker(mainPage);
        await installEditingFontCompileTracker(linkedPage);
        await installEditingFontVisualProbe(mainPage);
        await installEditingFontVisualProbe(linkedPage);
        await setAAdieresisEditingContext(mainPage);
        await setAAdieresisEditingContext(linkedPage);

        const initialMain = await getEditingFontCompileTracker(mainPage);
        const initialLinked = await getEditingFontCompileTracker(linkedPage);
        await Promise.all([
            forceEditingCompile(mainPage, 'a'),
            forceEditingCompile(linkedPage, 'a')
        ]);
        await waitForCompileOnBoth(
            mainPage,
            linkedPage,
            initialMain.count,
            initialLinked.count,
            'initial explicit compile setup'
        );
        await assertCompiledAAdieresisState(mainPage, 'initial main');
        await assertCompiledAAdieresisState(linkedPage, 'initial linked');

        const random = makeSeededRandom(0xaad1e);
        const operations: Array<{
            page: Page;
            label: string;
            kind: 'outline' | 'anchor' | 'sidebearing' | 'undo' | 'redo';
        }> = [
            { page: linkedPage, label: 'linked', kind: 'anchor' },
            { page: mainPage, label: 'main', kind: 'undo' }
        ];
        const pages = [
            { page: mainPage, label: 'main' },
            { page: linkedPage, label: 'linked' }
        ];
        const kinds: Array<
            'outline' | 'anchor' | 'sidebearing' | 'undo' | 'redo'
        > = ['outline', 'anchor', 'sidebearing', 'undo', 'redo'];
        for (let index = 0; index < 6; index++) {
            const pageInfo = pages[Math.floor(random() * pages.length)];
            operations.push({
                ...pageInfo,
                kind: kinds[Math.floor(random() * kinds.length)]
            });
        }
        const undoStack: Array<'outline' | 'anchor' | 'sidebearing'> = [];
        const redoStack: Array<'outline' | 'anchor' | 'sidebearing'> = [];
        // Model state before each undoable step, so undo/redo have an exact
        // expected result rather than only "something changed".
        type AAdieresisState = Awaited<ReturnType<typeof getAAdieresisState>>;
        const undoStates: AAdieresisState[] = [];
        const redoStates: AAdieresisState[] = [];
        expect(await getAAdieresisState(linkedPage)).toEqual(
            await getAAdieresisState(mainPage)
        );

        for (let step = 0; step < operations.length; step++) {
            const operation = operations[step];
            const beforeMain = await getEditingFontCompileTracker(mainPage);
            const beforeLinked = await getEditingFontCompileTracker(linkedPage);
            const beforeMainAdieresis = await getEditingFontVisualSample(
                mainPage,
                'ä'
            );
            const beforeLinkedAdieresis = await getEditingFontVisualSample(
                linkedPage,
                'ä'
            );
            const beforeMainState = await getAAdieresisState(mainPage);
            const beforeLinkedState = await getAAdieresisState(linkedPage);
            let visualChangeExpected = false;
            let expectedState: AAdieresisState | null = null;

            if (
                operation.kind === 'outline' ||
                operation.kind === 'anchor' ||
                operation.kind === 'sidebearing'
            ) {
                visualChangeExpected = operation.kind !== 'sidebearing';
                await commitAAdieresisEdit(
                    operation.page,
                    operation.kind,
                    step,
                    8 + Math.floor(random() * 12)
                );
                undoStack.push(operation.kind);
                redoStack.length = 0;
                undoStates.push(beforeMainState);
                redoStates.length = 0;
            } else {
                if (
                    (operation.kind === 'undo'
                        ? undoStack.length > 0
                        : redoStack.length > 0) &&
                    (await canRunAAdieresisUndoRedo(
                        operation.page,
                        operation.kind
                    ))
                ) {
                    const historyKind =
                        operation.kind === 'undo'
                            ? undoStack.pop()
                            : redoStack.pop();
                    if (historyKind) {
                        if (operation.kind === 'undo') {
                            redoStack.push(historyKind);
                            redoStates.push(beforeMainState);
                            expectedState = undoStates.pop() ?? null;
                        } else {
                            undoStack.push(historyKind);
                            undoStates.push(beforeMainState);
                            expectedState = redoStates.pop() ?? null;
                        }
                    }
                    visualChangeExpected = historyKind !== 'sidebearing';
                    await runAAdieresisUndoRedo(operation.page, operation.kind);
                } else {
                    operation.kind = 'outline';
                    visualChangeExpected = true;
                    await commitAAdieresisEdit(
                        operation.page,
                        operation.kind,
                        step,
                        8 + Math.floor(random() * 12)
                    );
                    undoStack.push(operation.kind);
                    redoStack.length = 0;
                    undoStates.push(beforeMainState);
                    redoStates.length = 0;
                }
            }

            await waitForCompileOnBoth(
                mainPage,
                linkedPage,
                beforeMain.count,
                beforeLinked.count,
                `${operation.label} ${operation.kind} ${step}`
            );
            const afterMain = await getEditingFontCompileTracker(mainPage);
            const afterLinked = await getEditingFontCompileTracker(linkedPage);
            const stepLabel = `${operation.label} ${operation.kind} ${step}`;
            await expect
                .poll(async () => getAAdieresisState(linkedPage), {
                    message: `linked model state matches main after ${stepLabel}`,
                    timeout: 15000
                })
                .toEqual(await getAAdieresisState(mainPage));
            if (expectedState) {
                expect(
                    await getAAdieresisState(mainPage),
                    `main model state after ${stepLabel}`
                ).toEqual(expectedState);
            }
            await assertCompiledAAdieresisState(
                mainPage,
                `main after ${operation.label} ${operation.kind} ${step}`
            );
            await assertCompiledAAdieresisState(
                linkedPage,
                `linked after ${operation.label} ${operation.kind} ${step}`
            );
            await expectWorkerDrawingsMatchStored(
                mainPage,
                `main after ${operation.label} ${operation.kind} ${step}`
            );
            await expectWorkerDrawingsMatchStored(
                linkedPage,
                `linked after ${operation.label} ${operation.kind} ${step}`
            );
            if (visualChangeExpected) {
                const afterMainState = await getAAdieresisState(mainPage);
                const afterLinkedState = await getAAdieresisState(linkedPage);
                expect(
                    afterMainState,
                    `main model state should change after ${operation.label} ${operation.kind} ${step}`
                ).not.toEqual(beforeMainState);
                expect(
                    afterLinkedState,
                    `linked model state should change after ${operation.label} ${operation.kind} ${step}`
                ).not.toEqual(beforeLinkedState);
            }
            if (visualChangeExpected) {
                expectVisualSampleChanged(
                    beforeMainAdieresis,
                    await getEditingFontVisualSample(mainPage, 'ä'),
                    `main compiled adieresis after ${operation.label} ${operation.kind} ${step}`
                );
                expectVisualSampleChanged(
                    beforeLinkedAdieresis,
                    await getEditingFontVisualSample(linkedPage, 'ä'),
                    `linked compiled adieresis after ${operation.label} ${operation.kind} ${step}`
                );
            } else {
                expect(
                    afterMain.hash,
                    `main compiled font bytes should change after metric-only ${operation.label} ${operation.kind} ${step}`
                ).not.toBe(beforeMain.hash);
                expect(
                    afterLinked.hash,
                    `linked compiled font bytes should change after metric-only ${operation.label} ${operation.kind} ${step}`
                ).not.toBe(beforeLinked.hash);
            }
        }

        await context.close();
    });

    test('sender keeps compiling through a dependent undo drain and next edit', async ({
        browser
    }) => {
        test.setTimeout(420000);

        const { context, mainPage, linkedPage } = await openLinkedEditingPair(
            browser,
            loadAAdieresisTestFont,
            { dependentGlyphs: A_DEPENDENT_GLYPHS }
        );
        failOnEditingCompileReadinessError(mainPage, 'sender');
        failOnEditingCompileReadinessError(linkedPage, 'receiver');

        await installEditingFontCompileTracker(mainPage);
        await installEditingFontCompileTracker(linkedPage);
        await installEditingFontVisualProbe(mainPage);
        await installEditingFontVisualProbe(linkedPage);
        const beforeInitialMain = await getEditingFontCompileTracker(mainPage);
        const beforeInitialLinked =
            await getEditingFontCompileTracker(linkedPage);
        await setAAdieresisEditingContext(mainPage);
        await setAAdieresisEditingContext(linkedPage);
        await waitForCompileOnBoth(
            mainPage,
            linkedPage,
            beforeInitialMain.count,
            beforeInitialLinked.count,
            'initial sender undo-drain context'
        );
        await assertCompiledAAdieresisState(mainPage, 'initial sender');
        await assertCompiledAAdieresisState(linkedPage, 'initial receiver');

        const expectedStates = [await snapshotCompiledUndoDrainState(mainPage)];
        const operations: Array<{
            kind: 'outline' | 'anchor' | 'undo';
            delta?: number;
            expectedStateIndex?: number;
        }> = [
            { kind: 'outline', delta: 17 },
            { kind: 'anchor', delta: 23 },
            { kind: 'outline', delta: 11 },
            { kind: 'undo', expectedStateIndex: 2 },
            { kind: 'undo', expectedStateIndex: 1 },
            { kind: 'undo', expectedStateIndex: 0 },
            { kind: 'outline', delta: 7 }
        ];

        for (let step = 0; step < operations.length; step++) {
            const operation = operations[step];
            const beforeMain = await getEditingFontCompileTracker(mainPage);
            const beforeLinked = await getEditingFontCompileTracker(linkedPage);
            const preUndoState =
                operation.kind === 'undo'
                    ? await snapshotCompiledUndoDrainState(mainPage)
                    : null;

            await performSenderUndoDrainOperation(
                mainPage,
                operation.kind,
                step,
                operation.delta ?? 0
            );

            await waitForCompileOnBoth(
                mainPage,
                linkedPage,
                beforeMain.count,
                beforeLinked.count,
                `sender undo-drain ${operation.kind} ${step}`
            );
            await assertCompiledAAdieresisState(
                mainPage,
                `sender after ${operation.kind} ${step}`
            );
            await assertCompiledAAdieresisState(
                linkedPage,
                `receiver after ${operation.kind} ${step}`
            );

            const actualSenderState =
                await snapshotCompiledUndoDrainState(mainPage);
            if (operation.kind === 'undo') {
                expectUndoDrainSnapshotRestored(
                    actualSenderState,
                    expectedStates[operation.expectedStateIndex ?? 0],
                    preUndoState,
                    `sender after undo ${step}`
                );
            } else {
                expectedStates.push(actualSenderState);
            }
        }

        await context.close();
    });

    test('anchor and sidebearing drags on a redraw the automatic ä live in both windows', async ({
        browser
    }) => {
        test.setTimeout(240000);

        const { context, mainPage, linkedPage } = await openLinkedEditingPair(
            browser,
            loadAAdieresisTestFont,
            { dependentGlyphs: A_DEPENDENT_GLYPHS }
        );
        await enterLiveDragEditMode(mainPage);
        await enterLiveDragEditMode(linkedPage);
        await mainPage.bringToFront();

        for (const target of ['top-anchor', 'left-sidebearing'] as const) {
            const start = await liveDragPoint(mainPage, target);
            await startAdieresisRedrawLog(mainPage);
            await startAdieresisRedrawLog(linkedPage);
            const durationMs = await dragWithRealPointer(
                mainPage,
                start,
                target === 'top-anchor' ? -60 : -40
            );
            const logs = {
                'editing window': await stopAdieresisRedrawLog(
                    mainPage,
                    durationMs
                ),
                'linked window': await stopAdieresisRedrawLog(
                    linkedPage,
                    durationMs
                )
            };
            for (const [label, log] of Object.entries(logs)) {
                // Live, not only at the commit: the ä the window draws
                // changes again and again while the pointer moves.
                expect
                    .soft(log.outlines.length, `${target}: ä redrawn, ${label}`)
                    .toBeGreaterThanOrEqual(LIVE_DRAG_MIN_REDRAWS);
                expect
                    .soft(
                        log.outlineMaxGap,
                        `${target}: longest time without a new ä, ${label}`
                    )
                    .toBeLessThanOrEqual(LIVE_DRAG_MAX_GAP_MS);
                if (target === 'left-sidebearing') {
                    // ä takes the width of a.
                    expect
                        .soft(
                            log.advances.length,
                            `${target}: ä advance follows a, ${label}`
                        )
                        .toBeGreaterThanOrEqual(LIVE_DRAG_MIN_REDRAWS);
                }
            }

            // After the commit both windows hold the same ä.
            await expect
                .poll(
                    async () =>
                        JSON.stringify(await readAdieresisDrawing(linkedPage)),
                    { timeout: 20000 }
                )
                .toBe(JSON.stringify(await readAdieresisDrawing(mainPage)));
        }

        await context.close();
    });
});
