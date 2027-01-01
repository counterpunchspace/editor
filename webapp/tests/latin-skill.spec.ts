import { test, expect } from './fixtures';
import { type Page } from '@playwright/test';
import {
    openMemoryFont,
    waitForOpenSessionReady,
    waitForPredicate
} from './helpers/snapshot-helper';

async function waitForLivePython(page: Page): Promise<void> {
    await waitForPredicate(
        page,
        () => {
            const win = window as typeof window & {
                __fontEditorReadyState?: string;
                pyodide?: { runPythonAsync?: unknown };
            };
            return (
                win.__fontEditorReadyState === 'ready' &&
                typeof win.pyodide?.runPythonAsync === 'function'
            );
        },
        180000
    );
}

test('adding a composed glyph stays responsive', async ({ page }) => {
    const warnings: string[] = [];
    page.on('console', (message) => {
        if (message.type() === 'warning') {
            warnings.push(message.text());
        }
    });
    await page.goto('/?test=true');
    await openMemoryFont(page, 'Fustat.glyphs');
    await waitForOpenSessionReady(page, 'Fustat.glyphs');
    await waitForLivePython(page);
    const before = warnings.length;
    await page.evaluate(() => {
        window.currentFontModel?.setPluginSetting(
            'space.counterpunch.ccmp',
            'composition_output',
            'ccmp'
        );
    });
    await page.evaluate(() => window.addGlyphsDialog.open());
    const search = page.getByRole('searchbox', { name: 'Search glyph data' });
    await search.waitFor({ state: 'visible' });
    await page.waitForFunction(() => {
        const input = document.querySelector(
            '#add-glyphs-modal input[aria-label="Search glyph data"]'
        ) as HTMLInputElement | null;
        return Boolean(input && !input.disabled);
    });
    await expect(
        page.locator('#add-glyphs-modal .add-glyphs-composition')
    ).toContainText('How new composite letters are built');
    await expect(
        page.locator(
            '#add-glyphs-modal input[type="radio"][name^="composition_output__"][value="ccmp"]'
        )
    ).toBeChecked();
    await search.fill('U+1EAC');
    const row = searchedGlyphRow(page, 'U+1EAC');
    await row.click();
    await page.locator('#add-glyphs-modal .dialog-button-primary').click();
    await expect
        .poll(
            () =>
                page.evaluate(() =>
                    Boolean(
                        window.currentFontModel?.findGlyphByCodepoint(0x1eac)
                    )
                ),
            { timeout: 20000 }
        )
        .toBe(true);
    const featureCode = await page.evaluate(() => {
        const font = window.currentFontModel;
        const glyph = font?.findGlyphByCodepoint(0x1eac);
        const managed = (font?.features?.features || []).find(([, code]) => {
            const stamp = (
                code.format_specific as
                    | {
                          'com.counterpunch.generator'?: { generator?: string };
                      }
                    | undefined
            )?.['com.counterpunch.generator'];
            return stamp?.generator === 'space.counterpunch.ccmp';
        });
        return {
            name: glyph?.name || '',
            code: managed?.[1].code || ''
        };
    });
    expect(featureCode.name.length).toBeGreaterThan(0);
    expect(featureCode.code).toContain(`sub ${featureCode.name} by`);
    const nestedScriptWarnings = warnings
        .slice(before)
        .filter((text) => text.includes('beforePythonExecution hook returned'));
    expect(nestedScriptWarnings).toEqual([]);
});

async function openAddGlyphs(page: Page): Promise<void> {
    await page.evaluate(() => window.addGlyphsDialog.open());
    const search = page.getByRole('searchbox', { name: 'Search glyph data' });
    await search.waitFor({ state: 'visible' });
    await page.waitForFunction(() => {
        const input = document.querySelector(
            '#add-glyphs-modal input[aria-label="Search glyph data"]'
        ) as HTMLInputElement | null;
        return Boolean(input && !input.disabled);
    });
}

function searchedGlyphRow(page: Page, query: string) {
    const codepoint = query.match(/^(?:U\+|0x)([0-9a-f]+)$/i);
    const pattern = codepoint
        ? new RegExp(`0x0*${codepoint[1]}`, 'i')
        : new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
    return page
        .locator('#add-glyphs-modal .add-glyph-row')
        .filter({ hasText: pattern })
        .first();
}

async function addSearchedGlyph(page: Page, query: string): Promise<void> {
    const search = page.getByRole('searchbox', { name: 'Search glyph data' });
    await search.fill(query);
    const row = searchedGlyphRow(page, query);
    await expect(row).toBeVisible();
    await row.click();
    await page.locator('#add-glyphs-modal .dialog-button-primary').click();
}

async function convertOverviewGlyph(
    page: Page,
    name: string,
    action: 'convert-to-components' | 'convert-to-ccmp'
): Promise<void> {
    await page.evaluate((glyphName) => {
        window.glyphOverviewInstance.selectAndRevealGlyphNames([glyphName]);
    }, name);
    const tile = page.locator(
        `#glyph-overview-container [data-glyph-name="${name}"]`
    );
    await expect(tile).toBeVisible();
    await tile.click({ button: 'right' });
    const item = page.locator(`.tippy-box:visible [data-action="${action}"]`);
    await expect(item).toBeVisible();
    await expect(item).not.toHaveAttribute('aria-disabled', 'true');
    await item.click();
}

test('arabic add glyphs can stay empty or copy composition outlines', async ({
    page
}) => {
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    page.on('console', (message) => {
        // A signed-out sign-in check answers 401 when the website runs
        // locally; like a refused one when it doesn't, it is not a failure.
        if (
            message.type() === 'error' &&
            !message.location().url.includes('/api/auth/me') &&
            !message.text().includes('/api/auth/me') &&
            !message.location().url.includes('/api/plugins/catalog') &&
            !message.text().includes('/api/plugins/catalog')
        ) {
            errors.push(`${message.text()} (${message.location().url})`);
        }
    });
    await page.goto('/?test=true');
    await openMemoryFont(page, 'Fustat.glyphs');
    await waitForOpenSessionReady(page, 'Fustat.glyphs');
    await waitForLivePython(page);
    await openAddGlyphs(page);
    await expect(
        page.locator('#add-glyphs-modal .add-glyphs-composition')
    ).toContainText('Empty');
    await expect(
        page.locator(
            '#add-glyphs-modal input[type="radio"][name^="composition_output__"][value="none"]'
        )
    ).toBeVisible();
    await expect(
        page.locator(
            '#add-glyphs-modal input[type="radio"][name^="composition_output__"][value="materialized"]'
        )
    ).toBeVisible();
    await expect(
        page.locator(
            '#add-glyphs-modal input[type="radio"][name^="composition_output__"][value="ccmp"]'
        )
    ).toBeChecked();
    await page
        .locator('#add-glyphs-modal')
        .getByRole('button', { name: 'Cancel' })
        .click();

    await page.evaluate(async () => {
        const fm = (window as any).fontManager;
        const existingCatalog = fm?.findCatalogGlyphByCodepoint?.(0x08a8);
        if (existingCatalog?.name) {
            await fm?.ensureLocalGlyphsHydrated?.([existingCatalog.name]);
        }
        const font = window.currentFontModel;
        const existing = font?.findGlyphByCodepoint(0x08a8);
        if (existing?.name) {
            font?.deleteGlyphs([existing.name]);
        }
        font?.setPluginSetting(
            'space.counterpunch.ccmp',
            'composition_output',
            'none'
        );
    });
    await openAddGlyphs(page);
    await expect(
        page.locator(
            '#add-glyphs-modal input[type="radio"][name^="composition_output__"][value="none"]'
        )
    ).toBeChecked();
    await addSearchedGlyph(page, 'U+08A8');
    await expect
        .poll(
            () =>
                page.evaluate(() => {
                    const glyph =
                        window.currentFontModel?.findGlyphByCodepoint(0x08a8);
                    const components = (glyph?.drawings || []).reduce(
                        (count, drawing) => count + drawing.components.length,
                        0
                    );
                    return {
                        present: Boolean(glyph),
                        components,
                        forms: Boolean(
                            window.currentFontModel?.findGlyph(
                                `${glyph?.name || ''}.init`
                            )
                        ),
                        dot: Boolean(
                            window.currentFontModel?.findGlyph(
                                'twoDotsHorizontalBelow-ar'
                            )
                        )
                    };
                }),
            { timeout: 20000 }
        )
        .toEqual({ present: true, components: 0, forms: false, dot: false });

    await page.evaluate(async () => {
        await (window as any).fontManager?.ensureLocalGlyphsHydrated?.([
            'a',
            'dieresiscomb',
            'adieresis'
        ]);
        const font = window.currentFontModel;
        const glyph = font?.findGlyphByCodepoint(0x08a8);
        if (glyph?.name) {
            font?.deleteGlyphs([glyph.name]);
        }
        font?.setPluginSetting(
            'space.counterpunch.ccmp',
            'composition_output',
            'materialized'
        );
    });
    await openAddGlyphs(page);
    await addSearchedGlyph(page, 'U+08A8');
    await expect
        .poll(
            () =>
                page.evaluate(() => {
                    const font = window.currentFontModel;
                    const glyph = font?.findGlyphByCodepoint(0x08a8);
                    const name = glyph?.name || '';
                    const components = (glyph?.drawings || []).some(
                        (drawing) => drawing.components.length > 0
                    );
                    const form = name
                        ? font?.findGlyph(`${name}.init`)
                        : undefined;
                    const dot = font?.findGlyph('twoDotsHorizontalBelow-ar');
                    const scale = (font?.upm || 1000) / 1000;
                    const dotDrawings = dot?.drawings || [];
                    const dotDrawn = dotDrawings.every(
                        (drawing) =>
                            Math.abs(drawing.width) < 0.5 &&
                            (drawing.anchors || []).length > 0 &&
                            (drawing.shapes || []).every(
                                (shape) => !shape.isPath()
                            )
                    );
                    const init = (font?.features?.features || []).find(
                        ([tag, code]) => {
                            const stamp = (
                                code.format_specific as
                                    | {
                                          'com.counterpunch.generator'?: {
                                              generator?: string;
                                          };
                                      }
                                    | undefined
                            )?.['com.counterpunch.generator'];
                            return (
                                tag === 'init' &&
                                stamp?.generator === 'space.counterpunch.arabic'
                            );
                        }
                    );
                    const rligCode = (font?.features?.features || [])
                        .filter(([tag]) => tag === 'rlig')
                        .map(([, code]) => code.code || '')
                        .join('\n');
                    return {
                        components,
                        form: Boolean(form),
                        dotDrawn:
                            Boolean(dot) && dotDrawings.length > 1 && dotDrawn,
                        init: (init?.[1].code || '').includes(
                            `sub ${name} by ${name}.init;`
                        ),
                        rlig:
                            rligCode.split('lookup lam_alef {').length - 1 === 1
                    };
                }),
            { timeout: 60000 }
        )
        .toEqual({
            components: true,
            form: true,
            dotDrawn: true,
            init: true,
            rlig: true
        });

    await page.evaluate(() => {
        window.glyphCanvas?.textRunEditor?.setTextBuffer(
            String.fromCodePoint(0x08a8)
        );
    });
    await expect
        .poll(
            () =>
                page.evaluate(() => {
                    const canvas = window.glyphCanvas?.canvas;
                    const context = canvas?.getContext('2d');
                    if (!canvas || !context) {
                        return 0;
                    }
                    const pixels = context.getImageData(
                        0,
                        0,
                        canvas.width,
                        canvas.height
                    ).data;
                    let red = 0;
                    for (let index = 0; index < pixels.length; index += 4) {
                        const r = pixels[index];
                        const g = pixels[index + 1];
                        const b = pixels[index + 2];
                        const a = pixels[index + 3];
                        const neutral =
                            Math.abs(r - g) < 18 && Math.abs(g - b) < 18;
                        if (
                            (a > 180 && r > 145 && r < 220 && neutral) ||
                            (a > 80 && r > 35 && r < 145 && neutral)
                        ) {
                            red += 1;
                        }
                    }
                    return red;
                }),
            { timeout: 45000 }
        )
        .toBeGreaterThan(40);

    await page.evaluate(() => {
        window.glyphOverviewInstance.selectAndRevealGlyphNames([
            'twoDotsHorizontalBelow-ar'
        ]);
    });
    await expect
        .poll(
            () =>
                page.evaluate(async () => {
                    const tile = document.querySelector(
                        '#glyph-overview-container [data-glyph-name="twoDotsHorizontalBelow-ar"]'
                    ) as HTMLElement | null;
                    tile?.scrollIntoView({
                        block: 'center',
                        inline: 'nearest'
                    });
                    await new Promise<void>((resolve) =>
                        requestAnimationFrame(() =>
                            requestAnimationFrame(() => resolve())
                        )
                    );
                    const tileCanvas = tile?.querySelector(
                        'canvas'
                    ) as HTMLCanvasElement | null;
                    const viewportCanvas = document.querySelector(
                        '.glyph-overview-viewport-canvas'
                    ) as HTMLCanvasElement | null;
                    let pixels: Uint8ClampedArray | null = null;
                    if (tileCanvas && tileCanvas.width > 0) {
                        const context = tileCanvas.getContext('2d');
                        if (context) {
                            pixels = context.getImageData(
                                0,
                                0,
                                tileCanvas.width,
                                tileCanvas.height
                            ).data;
                        }
                    } else if (
                        tile &&
                        viewportCanvas &&
                        viewportCanvas.width > 0
                    ) {
                        const context = viewportCanvas.getContext('2d');
                        const tileRect = tile.getBoundingClientRect();
                        const vpRect = viewportCanvas.getBoundingClientRect();
                        if (context && vpRect.width > 0 && vpRect.height > 0) {
                            const scaleX = viewportCanvas.width / vpRect.width;
                            const scaleY =
                                viewportCanvas.height / vpRect.height;
                            const sx = Math.max(
                                0,
                                Math.floor(
                                    (tileRect.left - vpRect.left) * scaleX
                                )
                            );
                            const sy = Math.max(
                                0,
                                Math.floor((tileRect.top - vpRect.top) * scaleY)
                            );
                            const sw = Math.min(
                                viewportCanvas.width - sx,
                                Math.ceil(tileRect.width * scaleX)
                            );
                            const sh = Math.min(
                                viewportCanvas.height - sy,
                                Math.ceil(tileRect.height * scaleY)
                            );
                            if (sw > 0 && sh > 0) {
                                pixels = context.getImageData(
                                    sx,
                                    sy,
                                    sw,
                                    sh
                                ).data;
                            }
                        }
                    }
                    if (!pixels) {
                        return 0;
                    }
                    let count = 0;
                    for (let index = 0; index < pixels.length; index += 4) {
                        const r = pixels[index];
                        const g = pixels[index + 1];
                        const b = pixels[index + 2];
                        const a = pixels[index + 3];
                        const neutral =
                            Math.abs(r - g) < 18 && Math.abs(g - b) < 18;
                        if (a > 40 && r < 230 && (neutral || r < 40)) {
                            count += 1;
                        }
                    }
                    return count;
                }),
            { timeout: 20000 }
        )
        .toBeGreaterThan(8);

    const letter = await page.evaluate(() => {
        const font = window.currentFontModel;
        const glyph = font?.findGlyphByCodepoint(0x08a8);
        const name = glyph?.name || '';
        font?.deleteGlyphs(
            [name, `${name}.init`, `${name}.medi`, `${name}.fina`].filter(
                (candidate) => candidate && font.findGlyph(candidate)
            )
        );
        font?.setPluginSetting(
            'space.counterpunch.ccmp',
            'composition_output',
            'ccmp'
        );
        return name;
    });
    await openAddGlyphs(page);
    await expect(
        page.locator(
            '#add-glyphs-modal input[type="radio"][name^="composition_output__"][value="ccmp"]'
        )
    ).toBeChecked();
    await addSearchedGlyph(page, 'U+08A8');
    await expect
        .poll(
            () =>
                page.evaluate((previous) => {
                    const font = window.currentFontModel;
                    const glyph = font?.findGlyphByCodepoint(0x08a8);
                    const name = glyph?.name || previous;
                    const ccmp = (font?.features?.features || []).find(
                        ([tag, code]) => {
                            const stamp = (
                                code.format_specific as
                                    | {
                                          'com.counterpunch.generator'?: {
                                              generator?: string;
                                          };
                                      }
                                    | undefined
                            )?.['com.counterpunch.generator'];
                            return (
                                tag === 'ccmp' &&
                                stamp?.generator === 'space.counterpunch.ccmp'
                            );
                        }
                    );
                    return {
                        name,
                        shell: (glyph?.drawings || []).every(
                            (drawing) => drawing.components.length === 0
                        ),
                        forms: Boolean(font?.findGlyph(`${name}.init`)),
                        dot: Boolean(
                            font?.findGlyph('twoDotsHorizontalBelow-ar')
                        ),
                        ccmp: (ccmp?.[1].code || '').includes(`sub ${name} by`)
                    };
                }, letter),
            { timeout: 20000 }
        )
        .toEqual({
            name: letter,
            shell: true,
            forms: false,
            dot: true,
            ccmp: true
        });

    await convertOverviewGlyph(page, letter, 'convert-to-components');
    await expect
        .poll(
            () =>
                page.evaluate((name) => {
                    const font = window.currentFontModel;
                    return ['init', 'medi', 'fina'].every((suffix) => {
                        const form = font?.findGlyph(`${name}.${suffix}`);
                        return Boolean(
                            form &&
                            (form.drawings || []).some(
                                (drawing) => drawing.components.length > 0
                            )
                        );
                    });
                }, letter),
            { timeout: 20000 }
        )
        .toBe(true);

    await convertOverviewGlyph(page, `${letter}.init`, 'convert-to-ccmp');
    await expect
        .poll(
            () =>
                page.evaluate((name) => {
                    const font = window.currentFontModel;
                    const ccmp = (font?.features?.features || []).find(
                        ([tag, code]) => {
                            const stamp = (
                                code.format_specific as
                                    | {
                                          'com.counterpunch.generator'?: {
                                              generator?: string;
                                          };
                                      }
                                    | undefined
                            )?.['com.counterpunch.generator'];
                            return (
                                tag === 'ccmp' &&
                                stamp?.generator === 'space.counterpunch.ccmp'
                            );
                        }
                    );
                    return {
                        forms: ['init', 'medi', 'fina'].some((suffix) =>
                            Boolean(font?.findGlyph(`${name}.${suffix}`))
                        ),
                        dot: Boolean(
                            font?.findGlyph('twoDotsHorizontalBelow-ar')
                        ),
                        ccmp: (ccmp?.[1].code || '').includes(`sub ${name} by`)
                    };
                }, letter),
            { timeout: 20000 }
        )
        .toEqual({ forms: false, dot: true, ccmp: true });
    expect(
        errors.filter(
            (message) =>
                !message.includes('ERR_CONNECTION_REFUSED') &&
                !message.includes('Failed to check auth status') &&
                !message.includes('Failed to fetch') &&
                !message.includes('/api/auth/me') &&
                !message.includes('/api/plugins/catalog') &&
                // Only a worktree has this file; 404 elsewhere.
                !message.includes('/worktree-config.json')
        )
    ).toEqual([]);
});

test('placeholder outlines follow harfbuzz pieces and stay out of the font', async ({
    page
}) => {
    test.setTimeout(180000);
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    page.on('console', (message) => {
        // A signed-out sign-in check answers 401 when the website runs
        // locally; like a refused one when it doesn't, it is not a failure.
        if (
            message.type() === 'error' &&
            !message.location().url.includes('/api/auth/me') &&
            !message.text().includes('/api/auth/me') &&
            !message.location().url.includes('/api/plugins/catalog') &&
            !message.text().includes('/api/plugins/catalog')
        ) {
            errors.push(`${message.text()} (${message.location().url})`);
        }
    });
    await page.goto('/?test=true');
    await openMemoryFont(page, 'YanoneKaffeesatz.designspace');
    await waitForOpenSessionReady(page, 'YanoneKaffeesatz.designspace');
    await waitForLivePython(page);
    await page.evaluate(async () => {
        await (window as any).fontManager?.ensureLocalGlyphsHydrated?.([
            'a',
            'dieresiscomb',
            'adieresis'
        ]);
        const font = window.currentFontModel;
        for (const name of ['a', 'dieresiscomb']) {
            const glyph = font?.findGlyph(name);
            if (!glyph) {
                continue;
            }
            for (const drawing of glyph.drawings || []) {
                while ((drawing.paths || []).length > 0) {
                    drawing.removeShape(drawing.paths[0]);
                }
            }
        }
        window.glyphCanvas?.textRunEditor?.setTextBuffer('ä');
    });

    await expect
        .poll(
            () =>
                page.evaluate(() => {
                    const textRun = window.glyphCanvas?.textRunEditor;
                    const names = textRun?.glyphNameBuffer || [];
                    const positions = names.map((_, index) =>
                        textRun?._getGlyphPosition(index)
                    );
                    const canvas = window.glyphCanvas?.canvas;
                    const context = canvas?.getContext('2d');
                    let red = 0;
                    if (canvas && context) {
                        const pixels = context.getImageData(
                            0,
                            0,
                            canvas.width,
                            canvas.height
                        ).data;
                        for (let index = 0; index < pixels.length; index += 4) {
                            const r = pixels[index];
                            const g = pixels[index + 1];
                            const b = pixels[index + 2];
                            const a = pixels[index + 3];
                            const neutral =
                                Math.abs(r - g) < 18 && Math.abs(g - b) < 18;
                            if (
                                (a > 180 && r > 145 && r < 220 && neutral) ||
                                (a > 80 && r > 35 && r < 145 && neutral)
                            ) {
                                red += 1;
                            }
                        }
                    }
                    const font = window.currentFontModel;
                    const base = font?.findGlyph('a');
                    const mark = font?.findGlyph('dieresiscomb');
                    const composed = font?.findGlyph('adieresis');
                    const pieces = (composed?.drawings || []).flatMap(
                        (drawing) =>
                            (drawing.components || []).map((component) => {
                                const transform = component.transform;
                                const translation = Array.isArray(transform)
                                    ? [transform[4], transform[5]]
                                    : transform?.translation || [0, 0];
                                return {
                                    name: String(component.reference || ''),
                                    x: Number(translation[0] || 0),
                                    y: Number(translation[1] || 0)
                                };
                            })
                    );
                    const basePiece = pieces.find(
                        (piece) => piece.name === 'a'
                    );
                    const markPiece = pieces.find(
                        (piece) => piece.name === 'dieresiscomb'
                    );
                    const basePaths = (base?.drawings || []).some(
                        (drawing) => (drawing.paths || []).length > 0
                    );
                    const markPaths = (mark?.drawings || []).some(
                        (drawing) => (drawing.paths || []).length > 0
                    );
                    const baseAnchors = (base?.drawings || []).some(
                        (drawing) => (drawing.anchors || []).length > 0
                    );
                    const markAnchors = (mark?.drawings || []).some(
                        (drawing) => (drawing.anchors || []).length > 0
                    );
                    const separated = Boolean(
                        basePiece &&
                        markPiece &&
                        (Math.abs(basePiece.x - markPiece.x) > 10 ||
                            Math.abs(basePiece.y - markPiece.y) > 10)
                    );
                    return {
                        ready:
                            red > 40 &&
                            separated &&
                            !basePaths &&
                            !markPaths &&
                            baseAnchors &&
                            markAnchors,
                        names,
                        red,
                        painted: red > 40,
                        hints: pieces.map((piece) => piece.name),
                        y0: positions[0]?.yOffset ?? 0,
                        y1: positions[1]?.yOffset ?? 0,
                        separated,
                        basePaths,
                        markPaths,
                        baseAnchors,
                        markAnchors
                    };
                }),
            { timeout: 45000 }
        )
        .toMatchObject({
            painted: true,
            basePaths: false,
            markPaths: false,
            baseAnchors: true,
            markAnchors: true,
            separated: true,
            hints: expect.arrayContaining(['a', 'dieresiscomb'])
        });

    await page.evaluate(() => {
        window.glyphOverviewInstance.selectAndRevealGlyphNames([
            'a',
            'adieresis'
        ]);
        for (const name of ['a', 'adieresis']) {
            document
                .querySelector(
                    `#glyph-overview-container [data-glyph-name="${name}"]`
                )
                ?.scrollIntoView({ block: 'center', inline: 'nearest' });
        }
    });
    await expect
        .poll(
            () =>
                page.evaluate(async () => {
                    const nextFrames = () =>
                        new Promise<void>((resolve) =>
                            requestAnimationFrame(() =>
                                requestAnimationFrame(() => resolve())
                            )
                        );
                    const pink = async (name: string): Promise<number> => {
                        (
                            window as unknown as {
                                glyphOverviewInstance?: {
                                    selectAndRevealGlyphNames?: (
                                        names: string[]
                                    ) => void;
                                };
                            }
                        ).glyphOverviewInstance?.selectAndRevealGlyphNames?.([
                            name
                        ]);
                        await nextFrames();
                        const node = document.querySelector(
                            `#glyph-overview-container [data-glyph-name="${name}"]`
                        );
                        node?.scrollIntoView({
                            block: 'center',
                            inline: 'nearest'
                        });
                        await nextFrames();
                        const canvases = document.querySelectorAll(
                            `#glyph-overview-container [data-glyph-name="${name}"] canvas`
                        );
                        let best = 0;
                        canvases.forEach((canvasNode) => {
                            const canvas = canvasNode as HTMLCanvasElement;
                            const context = canvas.getContext('2d');
                            if (!context || canvas.width === 0) {
                                return;
                            }
                            const pixels = context.getImageData(
                                0,
                                0,
                                canvas.width,
                                canvas.height
                            ).data;
                            let count = 0;
                            for (
                                let index = 0;
                                index < pixels.length;
                                index += 4
                            ) {
                                const a = pixels[index + 3];
                                if (a > 40) {
                                    count += 1;
                                }
                            }
                            best = Math.max(best, count);
                        });
                        if (best === 0 && node) {
                            const viewportCanvas = document.querySelector(
                                '.glyph-overview-viewport-canvas'
                            ) as HTMLCanvasElement | null;
                            const context = viewportCanvas?.getContext('2d');
                            if (
                                viewportCanvas &&
                                context &&
                                viewportCanvas.width > 0
                            ) {
                                const tileRect = (
                                    node as HTMLElement
                                ).getBoundingClientRect();
                                const vpRect =
                                    viewportCanvas.getBoundingClientRect();
                                if (vpRect.width > 0 && vpRect.height > 0) {
                                    const scaleX =
                                        viewportCanvas.width / vpRect.width;
                                    const scaleY =
                                        viewportCanvas.height / vpRect.height;
                                    const sx = Math.max(
                                        0,
                                        Math.floor(
                                            (tileRect.left - vpRect.left) *
                                                scaleX
                                        )
                                    );
                                    const sy = Math.max(
                                        0,
                                        Math.floor(
                                            (tileRect.top - vpRect.top) * scaleY
                                        )
                                    );
                                    const sw = Math.min(
                                        viewportCanvas.width - sx,
                                        Math.ceil(tileRect.width * scaleX)
                                    );
                                    const sh = Math.min(
                                        viewportCanvas.height - sy,
                                        Math.ceil(tileRect.height * scaleY)
                                    );
                                    if (sw > 0 && sh > 0) {
                                        const pixels = context.getImageData(
                                            sx,
                                            sy,
                                            sw,
                                            sh
                                        ).data;
                                        let count = 0;
                                        for (
                                            let index = 0;
                                            index < pixels.length;
                                            index += 4
                                        ) {
                                            if (pixels[index + 3] > 40) {
                                                count += 1;
                                            }
                                        }
                                        best = count;
                                    }
                                }
                            }
                        }
                        return best;
                    };
                    return `${await pink('a')},${await pink('adieresis')}`;
                }),
            { timeout: 20000 }
        )
        .toMatch(/^[1-9]\d*,[1-9]\d*$/);

    await page.evaluate(async () => {
        await window.glyphCanvas.textRunEditor.selectGlyphByIndex(0, true);
    });
    await expect
        .poll(
            () =>
                page.evaluate(() => {
                    const active = Boolean(
                        window.glyphCanvas?.outlineEditor?.active
                    );
                    const canvas = window.glyphCanvas?.canvas;
                    const context = canvas?.getContext('2d');
                    let red = 0;
                    if (canvas && context) {
                        const pixels = context.getImageData(
                            0,
                            0,
                            canvas.width,
                            canvas.height
                        ).data;
                        for (let index = 0; index < pixels.length; index += 4) {
                            const r = pixels[index];
                            const g = pixels[index + 1];
                            const b = pixels[index + 2];
                            const a = pixels[index + 3];
                            const neutral =
                                Math.abs(r - g) < 18 && Math.abs(g - b) < 18;
                            if (
                                (a > 180 && r > 145 && r < 220 && neutral) ||
                                (a > 80 && r > 35 && r < 145 && neutral)
                            ) {
                                red += 1;
                            }
                        }
                    }
                    return { active, red, ready: active && red > 40 };
                }),
            { timeout: 20000 }
        )
        .toMatchObject({ ready: true });
    expect(
        errors.filter(
            (message) =>
                !message.includes('ERR_CONNECTION_REFUSED') &&
                !message.includes('Failed to check auth status') &&
                !message.includes('Failed to fetch') &&
                !message.includes('/api/auth/me') &&
                !message.includes('/api/plugins/catalog') &&
                // Only a worktree has this file; 404 elsewhere.
                !message.includes('/worktree-config.json')
        )
    ).toEqual([]);
});

test('placeholder sample outlines punch counters with the nonzero rule', async ({
    page
}) => {
    test.setTimeout(180000);
    await page.goto('/?test=true');
    await openMemoryFont(page, 'Fustat.glyphs');
    await waitForOpenSessionReady(page, 'Fustat.glyphs');
    await waitForLivePython(page);
    const prepared = await page.evaluate(async () => {
        await (window as any).fontManager?.ensureLocalGlyphsHydrated?.([
            'heh-ar'
        ]);
        const font = window.currentFontModel;
        const glyph = font?.findGlyph('heh-ar');
        if (!glyph) {
            return { ok: false, reason: 'missing heh-ar', shapes: '' };
        }
        for (const drawing of glyph.drawings || []) {
            let guard = 0;
            while ((drawing.shapes || []).length > 0 && guard < 80) {
                drawing.removeShape(0);
                guard += 1;
            }
        }
        const shapes = (glyph.drawings || [])
            .map((drawing) => (drawing.shapes || []).length)
            .join(',');
        window.glyphCanvas?.textRunEditor?.setTextBuffer('/heh-ar ');
        window.glyphOverviewInstance?.selectAndRevealGlyphNames?.(['heh-ar']);
        return { ok: shapes === '' || /^0(,0)*$/.test(shapes), shapes };
    });
    expect(prepared.shapes).toMatch(/^0(,0)*$/);
    expect(prepared.ok).toBe(true);

    const probe = () =>
        page.evaluate(async () => {
            const textRun = window.glyphCanvas?.textRunEditor;
            if (!textRun?.glyphNameBuffer?.length) {
                return 'waiting';
            }
            if (!window.glyphCanvas?.outlineEditor?.active) {
                await textRun.selectGlyphByIndex(0, true);
                window.glyphCanvas?.resetZoomAndPosition?.();
                const vmInit = (window.glyphCanvas as any)?.viewportManager;
                if (vmInit && Number(vmInit.scale) < 0.35) {
                    (window.glyphCanvas as any)?.setScaleTowardFocus?.(0.5);
                }
                window.glyphCanvas?.render?.();
            }
            const isInk = (
                r: number,
                g: number,
                b: number,
                a: number
            ): boolean => {
                const neutral = Math.abs(r - g) < 18 && Math.abs(g - b) < 18;
                return a > 40 && r < 230 && (neutral || r < 40);
            };
            const hole = (
                canvas: HTMLCanvasElement,
                painted: (
                    r: number,
                    g: number,
                    b: number,
                    a: number
                ) => boolean,
                region?: { x0: number; y0: number; x1: number; y1: number }
            ): string => {
                const context = canvas.getContext('2d');
                if (!context || canvas.width === 0) {
                    return '0,0,0';
                }
                const x0 = Math.max(0, Math.floor(region?.x0 ?? 0));
                const y0 = Math.max(0, Math.floor(region?.y0 ?? 0));
                const x1 = Math.min(
                    canvas.width,
                    Math.ceil(region?.x1 ?? canvas.width)
                );
                const y1 = Math.min(
                    canvas.height,
                    Math.ceil(region?.y1 ?? canvas.height)
                );
                const w = x1 - x0;
                const h = y1 - y0;
                if (w <= 0 || h <= 0) {
                    return '0,0,0';
                }
                const pixels = context.getImageData(x0, y0, w, h).data;
                let minX = w;
                let minY = h;
                let maxX = 0;
                let maxY = 0;
                let red = 0;
                const hit: boolean[] = [];
                for (let y = 0; y < h; y += 1) {
                    for (let x = 0; x < w; x += 1) {
                        const index = (y * w + x) * 4;
                        const on = painted(
                            pixels[index],
                            pixels[index + 1],
                            pixels[index + 2],
                            pixels[index + 3]
                        );
                        hit.push(on);
                        if (!on) {
                            continue;
                        }
                        red += 1;
                        minX = Math.min(minX, x);
                        minY = Math.min(minY, y);
                        maxX = Math.max(maxX, x);
                        maxY = Math.max(maxY, y);
                    }
                }
                if (red < 20) {
                    return `${red},0,0`;
                }
                const cx = Math.round((minX + maxX) / 2);
                const cy = Math.round((minY + maxY) / 2);
                const center = hit[cy * w + cx] ? 1 : 0;
                let edge = 0;
                for (let y = minY; y <= maxY; y += 1) {
                    for (let x = minX; x <= maxX; x += 1) {
                        const onBorder =
                            x <= minX + 1 ||
                            x >= maxX - 1 ||
                            y <= minY + 1 ||
                            y >= maxY - 1;
                        if (onBorder && hit[y * w + x]) {
                            edge += 1;
                        }
                    }
                }
                return `${red},${center},${edge}`;
            };
            const editor = window.glyphCanvas?.canvas;
            let editorRegion:
                { x0: number; y0: number; x1: number; y1: number } | undefined;
            const vm = (window.glyphCanvas as any)?.viewportManager;
            const oe = (window.glyphCanvas as any)?.outlineEditor;
            if (
                editor &&
                oe?.active &&
                typeof vm?.fontToScreenCoordinates === 'function'
            ) {
                const rect = editor.getBoundingClientRect();
                const scaleX = rect.width > 0 ? editor.width / rect.width : 1;
                const scaleY =
                    rect.height > 0 ? editor.height / rect.height : 1;
                const originX = Number(oe.glyphOriginX ?? 0);
                const originY = Number(oe.glyphOriginY ?? 0);
                const width = Number(
                    oe.getCurrentDrawingData?.()?.width ??
                        window.currentFontModel?.findGlyph?.('heh-ar')
                            ?.drawings?.[0]?.width ??
                        600
                );
                const topLeft = vm.fontToScreenCoordinates(
                    originX,
                    originY + 900
                );
                const bottomRight = vm.fontToScreenCoordinates(
                    originX + width,
                    originY - 300
                );
                // Inset by 3 backing pixels horizontally to exclude the 1px vertical
                // sidebearing metrics lines and the "ascender+capheight" metrics label.
                editorRegion = {
                    x0: Math.min(topLeft.x, bottomRight.x) * scaleX + 3,
                    y0: Math.min(topLeft.y, bottomRight.y) * scaleY,
                    x1: Math.max(topLeft.x, bottomRight.x) * scaleX - 3,
                    y1: Math.max(topLeft.y, bottomRight.y) * scaleY
                };
            }
            const editorSample =
                editor && window.glyphCanvas?.outlineEditor?.active
                    ? hole(editor, isInk, editorRegion)
                    : 'inactive';
            const tiles = document.querySelectorAll(
                '#glyph-overview-container [data-glyph-name="heh-ar"] canvas'
            );
            let tileSample = '0,0,0';
            let tileRed = -1;
            tiles.forEach((node) => {
                const sample = hole(node as HTMLCanvasElement, isInk);
                const red = Number(sample.split(',')[0]);
                if (red > tileRed) {
                    tileRed = red;
                    tileSample = sample;
                }
            });
            if (tileRed <= 0) {
                const tileEl = document.querySelector(
                    '#glyph-overview-container [data-glyph-name="heh-ar"]'
                ) as HTMLElement | null;
                const viewportCanvas = document.querySelector(
                    '.glyph-overview-viewport-canvas'
                ) as HTMLCanvasElement | null;
                const vpCtx = viewportCanvas?.getContext('2d');
                if (
                    tileEl &&
                    viewportCanvas &&
                    vpCtx &&
                    viewportCanvas.width > 0
                ) {
                    const tileRect = tileEl.getBoundingClientRect();
                    const vpRect = viewportCanvas.getBoundingClientRect();
                    if (vpRect.width > 0 && vpRect.height > 0) {
                        const scaleX = viewportCanvas.width / vpRect.width;
                        const scaleY = viewportCanvas.height / vpRect.height;
                        const sx = Math.max(
                            0,
                            Math.floor((tileRect.left - vpRect.left) * scaleX)
                        );
                        const sy = Math.max(
                            0,
                            Math.floor((tileRect.top - vpRect.top) * scaleY)
                        );
                        const sw = Math.min(
                            viewportCanvas.width - sx,
                            Math.ceil(tileRect.width * scaleX)
                        );
                        const sh = Math.min(
                            viewportCanvas.height - sy,
                            Math.ceil(tileRect.height * scaleY)
                        );
                        if (sw > 0 && sh > 0) {
                            const scratch = document.createElement('canvas');
                            scratch.width = sw;
                            scratch.height = sh;
                            const sctx = scratch.getContext('2d');
                            if (sctx) {
                                sctx.drawImage(
                                    viewportCanvas,
                                    sx,
                                    sy,
                                    sw,
                                    sh,
                                    0,
                                    0,
                                    sw,
                                    sh
                                );
                                tileSample = hole(scratch, isInk);
                            }
                        }
                    }
                }
            }
            const punched = (sample: string): boolean => {
                const [red, center, edge] = sample.split(',').map(Number);
                return red > 40 && edge > 4 && center === 0;
            };
            if (punched(editorSample) && punched(tileSample)) {
                return 'ok';
            }
            return `${textRun.glyphNameBuffer.join('+')}|${editorSample}|${tileSample}`;
        });

    await expect.poll(probe, { timeout: 60000 }).toBe('ok');
});
