/**
 * Helpers for the live cloud fuzz spec: a fixture font with automatic
 * composites and metrics-key chains, page-side edit operations that use the
 * editor’s own commit paths, and the checks every step runs in every window.
 */
import { expect, type Page } from '@playwright/test';
import { rectLineNodes } from './babelfont-test-data';
import { collectBinaryFacts } from './fuzz-binary-checks';

export const FUZZ_STATIONS = [
    { id: 'M1', wght: 100 },
    { id: 'M2', wght: 900 }
] as const;
export type FuzzStationId = (typeof FUZZ_STATIONS)[number]['id'];

/**
 * Arabic glyphs, the only ones in right-to-left kerning: beh-ar kerns first
 * with its left group BEH, alef-ar second with its right group ALEF.
 */
export const FUZZ_ARABIC_GLYPHS: Record<string, number> = {
    'beh-ar': 0x0628,
    'alef-ar': 0x0627,
    'reh-ar': 0x0631
};
/** Right-to-left pairs, read from the right: first glyph, then second. */
export const FUZZ_RTL_KERN_PAIRS = [
    'beh-ar:alef-ar',
    'reh-ar:alef-ar',
    'alef-ar:beh-ar',
    'beh-ar:@ALEF',
    '@BEH:alef-ar',
    '@BEH:@ALEF'
];

/** Location the compiled outlines are compared at (between the masters). */
export const FUZZ_COMPARE_LOCATION = { wght: 500 };

/** Every glyph the fuzz edits or that follows an edited glyph. */
export const FUZZ_GLYPHS = [
    'l',
    'n',
    'm',
    'idotless',
    'a',
    'o',
    'dieresiscomb',
    'acutecomb',
    'dotaccentcomb',
    'adieresis',
    'aacute',
    'odieresis',
    'i',
    'idieresis',
    'adieresis.ss01',
    'a_o',
    'p',
    'q',
    ...Object.keys(FUZZ_ARABIC_GLYPHS)
];

/** Text that shapes to every fuzz glyph, so the compiled check sees all. */
// U+E001 maps to adieresis.ss01 only while a Unicode edit has added it.
// U+E002 maps to a_o (multi-base automatic ligature exercising kerning recomposition).
export const FUZZ_TEXT = 'lnmıaoäáöiï̈́̇pq\u0628\u0627\u0631';

/**
 * `p` takes the outline-structure edits (points and contours added and
 * removed, direction, open and closed, transforms, anchors, free,
 * background and variation drawings); `q` is built from manual components.
 */
export const FUZZ_STRUCTURE_GLYPH = 'p';
export const FUZZ_COMPONENT_GLYPH = 'q';
/** Glyphs the fuzz adds, renames and deletes start with this. */
export const FUZZ_NEW_GLYPH_PREFIX = 'fuzz.';
/** Second feature the fuzz adds, removes and moves. */
export const FUZZ_EXTRA_FEATURE: [string, string] = [
    'ss02',
    'sub o by odieresis;'
];
/**
 * Declared as a Latin font declares them. The prefix edit drops `latn` at
 * times: then the compiler registers marks under DFLT alone while kerning
 * still adds a `latn` record, and Latin text loses mark positioning.
 */
export const FUZZ_LANGUAGE_SYSTEMS =
    'languagesystem DFLT dflt;\nlanguagesystem latn dflt;';
export const FUZZ_LANGUAGE_SYSTEMS_DFLT_ONLY = 'languagesystem DFLT dflt;';

export const FUZZ_BASES_WITH_TOP = ['a', 'o', 'idotless'];
export const FUZZ_MARKS = ['dieresiscomb', 'acutecomb', 'dotaccentcomb'];
export const FUZZ_OUTLINE_GLYPHS = [
    'l',
    'n',
    'm',
    'idotless',
    'a',
    'o',
    ...FUZZ_MARKS
];
export const FUZZ_WIDTH_GLYPHS = ['l', 'a', 'o'];
export const FUZZ_COMPOSITES = [
    'adieresis',
    'aacute',
    'odieresis',
    'i',
    'idieresis',
    'a_o'
];
export const FUZZ_KERN_PAIRS = [
    'a:o',
    'o:a',
    'l:n',
    'n:o',
    'i:l',
    // Group pairs: `@L` is the first-side group of `l`, `@A` the second-side
    // group of `a` (see FUZZ_KERN_GROUPS).
    '@L:a',
    'o:@A'
];

/** Kerning groups of the fixture: first side (MMK_R) and second side (MMK_L). */
export const FUZZ_KERN_GROUPS = {
    first: { L: ['l'], ALEF: ['alef-ar'] } as Record<string, string[]>,
    second: { A: ['a'], BEH: ['beh-ar'] } as Record<string, string[]>
};
/** Glyphs a kerning-group edit adds to or removes from the group `L`. */
export const FUZZ_GROUP_GLYPHS = ['n', 'm'];
/** The feature the fuzz edits, and its code before any edit. */
export const FUZZ_FEATURE_TAG = 'ss01';
export const FUZZ_FEATURE_CODE = 'sub adieresis by adieresis.ss01;';
/** Glyph whose catalog entry a Unicode edit changes (not in the text run). */
export const FUZZ_UNICODE_GLYPH = 'adieresis.ss01';
/** The extra codepoint a Unicode edit adds or removes. */
export const FUZZ_EXTRA_CODEPOINT = 0xe001;
/**
 * Room layout the fuzz font is saved with: several catalog and kerning
 * rooms, so edits cross rooms. Real fonts get this many only with
 * thousands of glyphs or tens of thousands of pairs.
 */
export const FUZZ_ROOM_LAYOUT = { catalogBuckets: 3, kerningBuckets: 3 };

/** Metrics keys the fixture sets, as [glyph, side, source, offset]. */
export const FUZZ_METRICS_KEYS: Array<
    [string, 'left' | 'right', string, number]
> = [
    ['n', 'left', 'l', 0],
    ['n', 'right', 'l', 0],
    ['m', 'left', 'n', 0],
    ['m', 'right', 'n', 0],
    ['idotless', 'left', 'l', -5],
    ['idotless', 'right', 'l', -5]
];

type Rect = [number, number, number, number];
type StationShapes = { rects: Rect[]; width: number; anchors?: Anchor[] };
type Anchor = { name: string; x: number; y: number };

function rectPath([x0, y0, x1, y1]: Rect) {
    return {
        nodes: rectLineNodes(x0, y0, x1, y0, x1, y1, x0, y1),
        closed: true
    };
}

function outlineGlyph(
    name: string,
    codepoints: number[],
    perStation: Record<FuzzStationId, StationShapes>,
    options: { category?: string; formatSpecific?: Record<string, string> } = {}
) {
    return {
        name,
        category: options.category ?? 'Base',
        ...(codepoints.length ? { codepoints } : {}),
        layers: FUZZ_STATIONS.map(({ id }) => ({
            width: perStation[id].width,
            id,
            master: { type: 'DefaultForMaster', master: id },
            shapes: perStation[id].rects.map(rectPath),
            anchors: perStation[id].anchors ?? [],
            guides: [],
            format_specific: {}
        })),
        exported: true,
        format_specific: options.formatSpecific ?? {}
    };
}

const AUTOMATIC = { 'com.schriftgestalt.Glyphs.alignment': 1 };
const MANUAL = { 'com.schriftgestalt.Glyphs.alignment': -1 };

function component(reference: string, x: number, y: number) {
    return {
        reference,
        format_specific: { ...AUTOMATIC },
        transform: {
            translation: [x, y],
            scale: [1, 1],
            rotation: 0,
            skew: [0, 0],
            order: 'RestOfTheWorld'
        }
    };
}

function manualComponent(reference: string, x: number, y: number) {
    return { ...component(reference, x, y), format_specific: { ...MANUAL } };
}

/** Two-master font: line-only contours, so bounds equal node extremes. */
export function makeFuzzFontJson(familyName: string): string {
    const bases: Record<string, Record<FuzzStationId, StationShapes>> = {
        l: {
            M1: { rects: [[80, 0, 140, 700]], width: 220 },
            M2: { rects: [[80, 0, 220, 700]], width: 300 }
        },
        n: {
            M1: {
                rects: [
                    [80, 0, 140, 500],
                    [380, 0, 440, 500]
                ],
                width: 520
            },
            M2: {
                rects: [
                    [80, 0, 220, 500],
                    [380, 0, 520, 500]
                ],
                width: 600
            }
        },
        m: {
            M1: {
                rects: [
                    [80, 0, 140, 500],
                    [330, 0, 390, 500],
                    [580, 0, 640, 500]
                ],
                width: 720
            },
            M2: {
                rects: [
                    [80, 0, 220, 500],
                    [330, 0, 470, 500],
                    [580, 0, 720, 500]
                ],
                width: 800
            }
        },
        idotless: {
            M1: {
                rects: [[75, 0, 135, 500]],
                width: 210,
                anchors: [{ name: 'top', x: 105, y: 500 }]
            },
            M2: {
                rects: [[75, 0, 215, 500]],
                width: 290,
                anchors: [{ name: 'top', x: 145, y: 500 }]
            }
        },
        a: {
            M1: {
                rects: [[60, 0, 400, 500]],
                width: 460,
                anchors: [{ name: 'top', x: 230, y: 500 }]
            },
            M2: {
                rects: [[60, 0, 480, 500]],
                width: 540,
                anchors: [{ name: 'top', x: 270, y: 500 }]
            }
        },
        o: {
            M1: {
                rects: [[60, 0, 440, 500]],
                width: 500,
                anchors: [{ name: 'top', x: 250, y: 500 }]
            },
            M2: {
                rects: [[60, 0, 520, 500]],
                width: 580,
                anchors: [{ name: 'top', x: 290, y: 500 }]
            }
        },
        p: {
            M1: {
                rects: [
                    [60, -200, 120, 500],
                    [120, 0, 420, 500]
                ],
                width: 480,
                anchors: [{ name: 'bottom', x: 90, y: -200 }]
            },
            M2: {
                rects: [
                    [60, -200, 200, 500],
                    [200, 0, 500, 500]
                ],
                width: 560,
                anchors: [{ name: 'bottom', x: 130, y: -200 }]
            }
        }
    };
    const marks: Record<string, Record<FuzzStationId, StationShapes>> = {
        dieresiscomb: {
            M1: {
                rects: [
                    [-100, 560, -40, 620],
                    [40, 560, 100, 620]
                ],
                width: 0,
                anchors: [{ name: '_top', x: 0, y: 500 }]
            },
            M2: {
                rects: [
                    [-120, 560, -30, 650],
                    [30, 560, 120, 650]
                ],
                width: 0,
                anchors: [{ name: '_top', x: 0, y: 500 }]
            }
        },
        acutecomb: {
            M1: {
                rects: [[-30, 560, 60, 700]],
                width: 0,
                anchors: [{ name: '_top', x: 0, y: 500 }]
            },
            M2: {
                rects: [[-40, 560, 80, 720]],
                width: 0,
                anchors: [{ name: '_top', x: 0, y: 500 }]
            }
        },
        dotaccentcomb: {
            M1: {
                rects: [[-30, 560, 30, 620]],
                width: 0,
                anchors: [{ name: '_top', x: 0, y: 500 }]
            },
            M2: {
                rects: [[-45, 560, 45, 650]],
                width: 0,
                anchors: [{ name: '_top', x: 0, y: 500 }]
            }
        }
    };
    const metricsFormatSpecific = (glyph: string) => {
        const keys = FUZZ_METRICS_KEYS.filter(([name]) => name === glyph);
        const value = (source: string, offset: number) =>
            offset
                ? `=${source}${offset < 0 ? '' : '+'}${offset}`
                : `=${source}`;
        const result: Record<string, string> = {};
        for (const [, side, source, offset] of keys) {
            result[side === 'left' ? 'metric_left' : 'metric_right'] = value(
                source,
                offset
            );
        }
        return result;
    };
    const codepoints: Record<string, number[]> = {
        'l': [0x6c],
        'n': [0x6e],
        'm': [0x6d],
        'idotless': [0x131],
        'a': [0x61],
        'o': [0x6f],
        'dieresiscomb': [0x308],
        'acutecomb': [0x301],
        'dotaccentcomb': [0x307],
        'adieresis': [0xe4],
        'aacute': [0xe1],
        'odieresis': [0xf6],
        'i': [0x69],
        'idieresis': [0xef],
        'adieresis.ss01': [0xe000],
        'a_o': [0xe002],
        'p': [0x70],
        'q': [0x71]
    };
    const composites: Array<[string, string, string]> = [
        ['adieresis', 'a', 'dieresiscomb'],
        ['aacute', 'a', 'acutecomb'],
        ['odieresis', 'o', 'dieresiscomb'],
        ['i', 'idotless', 'dotaccentcomb'],
        ['idieresis', 'idotless', 'dieresiscomb']
    ];
    const compositeGlyph = (name: string, base: string, mark: string) => ({
        name,
        category: 'Base',
        codepoints: codepoints[name],
        layers: FUZZ_STATIONS.map(({ id }) => {
            const top = bases[base][id].anchors![0];
            return {
                width: bases[base][id].width,
                id,
                master: { type: 'DefaultForMaster', master: id },
                shapes: [
                    component(base, 0, 0),
                    component(mark, top.x, top.y - 500)
                ],
                anchors: [],
                guides: [],
                format_specific: {}
            };
        }),
        exported: true,
        format_specific: {}
    });
    const notdef = outlineGlyph('.notdef', [], {
        M1: { rects: [[50, 0, 450, 700]], width: 500 },
        M2: { rects: [[50, 0, 450, 700]], width: 500 }
    });
    const arabicGlyphs = Object.entries(FUZZ_ARABIC_GLYPHS).map(
        ([name, codepoint], index) =>
            outlineGlyph(name, [codepoint], {
                M1: {
                    rects: [[40, 0, 100 + index * 60, 300]],
                    width: 200 + index * 60
                },
                M2: {
                    rects: [[40, 0, 160 + index * 60, 300]],
                    width: 260 + index * 60
                }
            })
    );
    const glyphs = [
        notdef,
        ...arabicGlyphs,
        ...Object.entries(bases).map(([name, perStation]) =>
            outlineGlyph(name, codepoints[name], perStation, {
                formatSpecific: metricsFormatSpecific(name)
            })
        ),
        ...Object.entries(marks).map(([name, perStation]) =>
            outlineGlyph(name, codepoints[name], perStation, {
                category: 'Mark'
            })
        ),
        ...composites.map(([name, base, mark]) =>
            compositeGlyph(name, base, mark)
        ),
        {
            name: FUZZ_COMPONENT_GLYPH,
            category: 'Base',
            codepoints: codepoints[FUZZ_COMPONENT_GLYPH],
            layers: FUZZ_STATIONS.map(({ id }) => ({
                width: bases.o[id].width + 160,
                id,
                master: { type: 'DefaultForMaster', master: id },
                shapes: [
                    manualComponent('o', 0, 0),
                    manualComponent('l', bases.o[id].width - 40, -200)
                ],
                anchors: [],
                guides: [],
                format_specific: {}
            })),
            exported: true,
            format_specific: {}
        },
        {
            name: 'adieresis.ss01',
            category: 'Base',
            codepoints: codepoints['adieresis.ss01'],
            layers: FUZZ_STATIONS.map(({ id }) => ({
                width: bases.a[id].width,
                id,
                master: { type: 'DefaultForMaster', master: id },
                shapes: [component('adieresis', 0, 0)],
                anchors: [],
                guides: [],
                format_specific: {}
            })),
            exported: true,
            format_specific: {}
        },
        {
            name: 'a_o',
            category: 'Ligature',
            codepoints: codepoints['a_o'],
            layers: FUZZ_STATIONS.map(({ id }) => ({
                width: bases.a[id].width + bases.o[id].width,
                id,
                master: { type: 'DefaultForMaster', master: id },
                shapes: [
                    component('a', 0, 0),
                    component('o', bases.a[id].width, 0)
                ],
                anchors: [],
                guides: [],
                format_specific: {}
            })),
            exported: true,
            format_specific: {}
        }
    ];
    return JSON.stringify({
        upm: 1000,
        version: [1, 0],
        axes: [
            {
                name: { dflt: 'Weight' },
                tag: 'wght',
                min: 100,
                default: 100,
                max: 900
            }
        ],
        instances: [
            {
                id: 'regular',
                name: { dflt: 'Regular' },
                location: { wght: 400 },
                custom_names: {},
                variable: false,
                format_specific: {}
            }
        ],
        masters: FUZZ_STATIONS.map(({ id, wght }) => ({
            name: { dflt: id === 'M1' ? 'Light' : 'Bold' },
            id,
            location: { wght },
            guides: [],
            metrics: {
                'XHeight': 500,
                'CapHeight': 700,
                'Ascender': 750,
                'Descender': -250,
                'XHeight overshoot': 10
            },
            kerning: {},
            kerning_rtl: {
                'beh-ar:alef-ar': id === 'M1' ? -20 : -40,
                '@BEH:@ALEF': id === 'M1' ? -30 : -50
            },
            custom_ot_values: {},
            format_specific: {}
        })),
        glyphs,
        date: new Date().toISOString(),
        names: { family_name: { dflt: familyName } },
        features: {
            classes: { fuzz: { code: 'a o' } },
            prefixes: { languagesystems: { code: FUZZ_LANGUAGE_SYSTEMS } },
            features: [[FUZZ_FEATURE_TAG, { code: FUZZ_FEATURE_CODE }]]
        },
        first_kern_groups: FUZZ_KERN_GROUPS.first,
        second_kern_groups: FUZZ_KERN_GROUPS.second,
        format_specific: {}
    });
}

/** Open a font from JSON in the memory filesystem, as the launcher does. */
export async function loadFuzzFont(page: Page, familyName: string) {
    const json = makeFuzzFontJson(familyName);
    const fontPath = `/user/${familyName}.babelfont`;
    await page.evaluate(
        async ({ json: fontJson, path }) => {
            const plugin = (window as any).pluginRegistry.get('memory');
            const adapter = plugin?.getAdapter?.();
            try {
                await adapter?.createFolder?.('/user');
            } catch {
                // Exists already.
            }
            await adapter?.writeFile?.(path, fontJson);
            window.dispatchEvent(
                new CustomEvent('fontLoaded', {
                    detail: {
                        path,
                        babelfontJson: fontJson,
                        sourcePlugin: plugin
                    }
                })
            );
        },
        { json, path: fontPath }
    );
    await page.waitForFunction(
        (path) => {
            const current = (window as any).fontManager?.currentFont;
            const editorFile = (window as any).stateManager?.editor_file || '';
            return (
                !!current &&
                (current.path === path ||
                    editorFile.includes(path.replace(/^\/+/, '')))
            );
        },
        fontPath,
        { timeout: 30000, polling: 25 }
    );
    await waitForAutomaticComposites(page);
}

export async function waitForAutomaticComposites(page: Page) {
    await page.waitForFunction(
        (names) => {
            const font = (window as any).currentFontModel;
            return names.every((name: string) =>
                (font?.findGlyph?.(name)?.drawings ?? []).every(
                    (drawing: any) =>
                        drawing?.isAutomaticAlignedDrawing?.() === true
                )
            );
        },
        FUZZ_COMPOSITES,
        { timeout: 30000, polling: 25 }
    );
}

export type FuzzSnapshot = {
    /** Every layer of every fuzz glyph, keyed by layer id: station, free,
     *  background and variation drawings alike; null for a missing glyph. */
    glyphs: Record<string, unknown>;
    /** Glyph-level data: category, production name, export, metrics keys,
     *  feature-variation rules, and what each layer is. */
    props: Record<string, unknown>;
    kerning: Record<string, Record<string, number>>;
    kerningRtl: Record<string, Record<string, number>>;
    /** Code of the fuzz feature (features room). */
    features: string | null;
    /** Feature tags in order, the other features' code, prefixes, classes. */
    featureSet: unknown;
    /** Kerning groups, first and second side, members sorted. */
    groups: Record<string, Record<string, string[]>>;
    /** Codepoints of every fuzz glyph (catalog rooms). */
    catalog: Record<string, number[]>;
    /** Font-wide data: axes, stations, instances and font info. */
    font: Record<string, unknown>;
    /** Stored font-deps edges (`sourceName -> targetName -> kind`). */
    deps: Record<string, Record<string, string>>;
};

/**
 * For each drawing, whether this window’s model still matches its own
 * documents (width, every shape and anchor), with the pending
 * collaborator-cascade previews: the evidence that tells drift (the model
 * differs) from a missing update (the documents differ).
 */
export async function readModelVsDocuments(
    page: Page,
    drawings: Array<[string, string]>
): Promise<string[]> {
    return page.evaluate((targets) => {
        const w = window as any;
        const lines = targets.map(([glyphName, drawingId]) => {
            const drift = w.changeBridge?.describeStoredDrawingDrift?.(
                glyphName,
                drawingId,
                w.currentFontModel
                    ?.findGlyph?.(glyphName)
                    ?.findDrawingById?.(drawingId)
            );
            if (!drift) {
                return `${glyphName}/${drawingId}: no sync engine`;
            }
            return drift.difference
                ? `${glyphName}/${drawingId}: model ${drift.model} DRIFTED from documents ${drift.stored}: ${drift.difference}`
                : `${glyphName}/${drawingId}: model matches its documents (${drift.model})`;
        });
        const pending = (w.remoteCascadePreview?.pendingTargets ?? []).map(
            (target: { glyphName: string; layerId: string }) =>
                `${target.glyphName}/${target.layerId}`
        );
        lines.push(`cascade previews: ${pending.join(', ') || 'none'}`);
        return lines;
    }, drawings);
}

export type CollabTraceEntry = {
    sequence: number;
    at: number;
    kind: string;
    glyphs: string[];
    detail: Record<string, unknown>;
};

/** The window’s collaboration trace (js/collab-trace.ts); empty if closed. */
export async function readCollabTrace(page: Page): Promise<CollabTraceEntry[]> {
    return page
        .evaluate(() => (window as any).__collabTrace?.entries ?? [])
        .catch(() => []);
}

/**
 * Trace entries as lines, `#sequence at+ms kind [glyphs] detail`: the last
 * `limit` entries that touched one of `focus`, or the last ones of all.
 */
export function formatCollabTrace(
    entries: CollabTraceEntry[],
    focus: string[] = [],
    limit = 40
): string[] {
    const wanted = new Set(focus);
    const chosen = wanted.size
        ? entries.filter((entry) =>
              entry.glyphs.some((glyph) => wanted.has(glyph))
          )
        : entries;
    return chosen
        .slice(-limit)
        .map(
            (entry) =>
                `#${entry.sequence} ${entry.at}ms ${entry.kind} [${entry.glyphs.join(' ')}] ${JSON.stringify(entry.detail).slice(0, 500)}`
        );
}

/** This window’s font model, normalised: rounded, anchors sorted. */
/**
 * A window that opens the font holds the glyphs its text shows and what they
 * need (a sparse working set); the overview loads the others as it shows
 * them. Load every live catalog glyph this window lacks, the way the
 * overview would, so its model can be compared whole. Returns their names.
 */
export async function loadCatalogGlyphs(page: Page): Promise<string[]> {
    // Wait until the live session's ready barrier has finished syncing the
    // layout rooms (including catalog:*): `/pack` can hold an older catalog
    // checkpoint whose live tail arrives over WebSocket during attach.
    await page.waitForFunction(
        () => {
            const plugin = (window as any).cloudPlugin;
            return !plugin || plugin.connectionStatus === 'connected';
        },
        undefined,
        { timeout: 60000, polling: 25 }
    );
    return page.evaluate(async (text) => {
        const w = window as any;
        const bridge = w.patchSyncEngine;
        bridge?.refreshOwnedCatalogFromYDoc?.();
        const fontJson = bridge?.getDocView?.();
        const catalog =
            fontJson?.glyphCatalog ??
            fontJson?.format_specific?.['space.counterpunch.cloud']
                ?.glyphCatalog ??
            {};
        const names = Object.values(catalog as Record<string, any>)
            .filter(
                (entry: any) =>
                    entry?.name &&
                    entry.deleted !== true &&
                    !bridge.hasResidentGlyphDocument?.(`glyph:${entry.glyphId}`)
            )
            .map((entry: any) => String(entry.name));
        if (names.length) {
            await w.cloudPlugin.ensureSparseHydration({
                text,
                glyphNames: names,
                purpose: 'ui'
            });
        }
        return names;
    }, FUZZ_TEXT);
}

export type FuzzConvergeRoomMeta = {
    glyphNameEntries: Array<[string, string]>;
    layoutIds: string[];
    roomUrl: string;
    assetId: string;
};

export type FuzzConvergeState = {
    snapshot: FuzzSnapshot;
    snapshotHash: string;
    broken: string[];
    pendingTargets: string[];
    pendingChecks: string[];
    hasCatchUpInFlight: boolean;
    roomMeta: FuzzConvergeRoomMeta | null;
};

export type FuzzConvergeDigestState = Omit<
    FuzzConvergeState,
    'snapshot' | 'snapshotHash'
> & {
    snapshot: FuzzSnapshot | null;
    snapshotHash: string | null;
};

/**
 * Snapshot (or exact canonical flattened SHA-256 digest when `digestOnly` is
 * true) + broken-document + cascade-preview + catch-up state (and optional
 * room meta on M) in a single `page.evaluate`, avoiding redundant serial CDP
 * round-trips per window during `converge`.
 */
export type FuzzConvergeAwaitHashChange = {
    fromHash?: string;
    expectedHash?: string;
    timeoutMs: number;
};

export async function readFuzzConvergeState(
    page: Page,
    options?: {
        includeRoomMeta?: boolean;
        digestOnly?: false;
        skipSnapshotIfHash?: string;
        skipSnapshotWhenPending?: false;
        awaitHashChange?: FuzzConvergeAwaitHashChange;
        flushPendingChecksWhenMatched?: boolean;
        retainPostCommitSnapshot?: boolean;
    }
): Promise<FuzzConvergeState>;
export async function readFuzzConvergeState(
    page: Page,
    options: {
        includeRoomMeta?: boolean;
        digestOnly: true;
        skipSnapshotIfHash?: string;
        skipSnapshotWhenPending?: boolean;
        awaitHashChange?: FuzzConvergeAwaitHashChange;
        flushPendingChecksWhenMatched?: boolean;
        retainPostCommitSnapshot?: boolean;
    }
): Promise<FuzzConvergeDigestState>;
export async function readFuzzConvergeState(
    page: Page,
    options: {
        includeRoomMeta?: boolean;
        digestOnly?: boolean;
        skipSnapshotIfHash?: string;
        skipSnapshotWhenPending: true;
        awaitHashChange?: FuzzConvergeAwaitHashChange;
        flushPendingChecksWhenMatched?: boolean;
        retainPostCommitSnapshot?: boolean;
    }
): Promise<FuzzConvergeDigestState>;
export async function readFuzzConvergeState(
    page: Page,
    options?: {
        includeRoomMeta?: boolean;
        digestOnly?: boolean;
        skipSnapshotIfHash?: string;
        skipSnapshotWhenPending?: boolean;
        awaitHashChange?: FuzzConvergeAwaitHashChange;
        flushPendingChecksWhenMatched?: boolean;
        retainPostCommitSnapshot?: boolean;
    }
): Promise<FuzzConvergeDigestState> {
    return page.evaluate(
        async ({
            names,
            featureTag,
            newPrefix,
            includeRoomMeta,
            digestOnly,
            skipSnapshotIfHash,
            skipSnapshotWhenPending,
            awaitHashChange,
            flushPendingChecksWhenMatched,
            retainPostCommitSnapshot
        }) => {
            const w = window as any;
            const bridge = w.patchSyncEngine;
            const currentFont = w.currentFontModel;
            // Cache `(revisionStamp, snapshotHash)` per window for digest-only
            // / unchanged-hash converge polls so already-converged windows skip
            // walking and re-hashing the full model while still reporting live
            // `broken`, `pendingTargets`, `pendingChecks`, and
            // `hasCatchUpInFlight` on every poll. Also holds event waiters for
            // FG-6 event-driven `awaitHashChange` convergence.
            type ConvergeDigestCache = {
                bridge: unknown;
                font: unknown;
                mut: number;
                revisionStamp: string | null;
                snapshotHash: string | null;
                lastSnapshot: unknown;
                waiters: Set<() => void>;
                readHash?: () => Promise<string | null>;
            };
            const notifyWaiters = (cache: ConvergeDigestCache | undefined) => {
                if (!cache?.waiters?.size) {
                    return;
                }
                const callbacks = [...cache.waiters];
                cache.waiters.clear();
                for (const cb of callbacks) {
                    cb();
                }
            };
            let digestCache = w.__fuzzConvergeDigestCache as
                ConvergeDigestCache | undefined;
            if (!digestCache || digestCache.bridge !== bridge) {
                digestCache = {
                    bridge,
                    font: currentFont,
                    mut: 0,
                    revisionStamp: null,
                    snapshotHash: null,
                    lastSnapshot: null,
                    waiters: new Set()
                };
                w.__fuzzConvergeDigestCache = digestCache;
                const bump = () => {
                    const cur = w.__fuzzConvergeDigestCache as
                        ConvergeDigestCache | undefined;
                    if (cur && cur.bridge === bridge) {
                        cur.mut += 1;
                        cur.lastSnapshot = null;
                        notifyWaiters(cur);
                    }
                };
                if (typeof bridge?.onCommittedChange === 'function') {
                    bridge.onCommittedChange(bump);
                }
                if (typeof bridge?.onLocalUpdate === 'function') {
                    bridge.onLocalUpdate(bump);
                }
                if (typeof bridge?.onDocumentLoaded === 'function') {
                    bridge.onDocumentLoaded(bump);
                }
                if (!w.__fuzzConvergeEventsBound) {
                    w.__fuzzConvergeEventsBound = true;
                    const bumpCurrent = () => {
                        const cur = w.__fuzzConvergeDigestCache as
                            ConvergeDigestCache | undefined;
                        if (cur) {
                            cur.mut += 1;
                            cur.lastSnapshot = null;
                            notifyWaiters(cur);
                        }
                    };
                    for (const ev of [
                        'glyphModified',
                        'fontModelUpdated',
                        'fontInfoUpdated',
                        'kerningUpdated',
                        'fontModelReady',
                        'cloud-sparse-residency-changed'
                    ]) {
                        window.addEventListener(ev, bumpCurrent);
                    }
                }
            } else {
                if (!digestCache.waiters) {
                    digestCache.waiters = new Set();
                }
                if (digestCache.font !== currentFont) {
                    digestCache.font = currentFont;
                    digestCache.mut += 1;
                    digestCache.revisionStamp = null;
                    digestCache.snapshotHash = null;
                    digestCache.lastSnapshot = null;
                }
            }
            const readOnce = (
                overrideDigestOnly?: boolean,
                skipSnapshotWhenUnsettled = false
            ) => {
                const effectiveDigestOnly = overrideDigestOnly ?? digestOnly;
                const liveFont = w.currentFontModel;
                if (digestCache!.font !== liveFont) {
                    digestCache!.font = liveFont;
                    digestCache!.mut += 1;
                    digestCache!.revisionStamp = null;
                    digestCache!.snapshotHash = null;
                    digestCache!.lastSnapshot = null;
                }
                const broken: string[] = (
                    w.__collabBrokenDocuments?.() ?? []
                ).map(
                    (entry: { documentId: string; error: string }) =>
                        `${entry.documentId}: ${entry.error}`
                );
                const pendingTargets: string[] = (
                    w.remoteCascadePreview?.pendingTargets ?? []
                ).map(
                    (target: { glyphName: string; layerId: string }) =>
                        `${target.glyphName}/${target.layerId}`
                );
                const pendingChecks: string[] = [
                    ...(w.remoteCascadePreview?.pendingChecks ?? [])
                ];
                const plugin = w.cloudPlugin;
                let hasCatchUpInFlight = false;
                const catchUpStates: Map<string, any> | undefined =
                    plugin?._glyphCatchUpStates;
                if (catchUpStates) {
                    for (const st of catchUpStates.values()) {
                        if (
                            st?.kind === 'in-flight' ||
                            st?.kind === 'rerun-queued' ||
                            (st?.kind === 'pending-retry' &&
                                (st.queuedForRetry || st.attempts > 0))
                        ) {
                            hasCatchUpInFlight = true;
                            break;
                        }
                    }
                }
                const session = plugin?._liveSession;
                const roomMeta = includeRoomMeta
                    ? {
                          glyphNameEntries: [
                              ...(w.changeBridge?._glyphNameById ?? new Map())
                          ] as Array<[string, string]>,
                          layoutIds: (bridge?.layoutDocumentIds?.() ??
                              []) as string[],
                          roomUrl: (session?._roomUrl as string) || '',
                          assetId: (session?._options?.assetId as string) || ''
                      }
                    : null;
                if (
                    ((effectiveDigestOnly || skipSnapshotWhenPending) &&
                        (broken.length > 0 || pendingTargets.length > 0)) ||
                    (skipSnapshotWhenUnsettled &&
                        broken.length === 0 &&
                        (pendingTargets.length > 0 || hasCatchUpInFlight))
                ) {
                    return {
                        snapshot: null,
                        snapshotHash: null,
                        broken,
                        pendingTargets,
                        pendingChecks,
                        hasCatchUpInFlight,
                        roomMeta
                    };
                }
                const currentFont = liveFont;
                const changeLogArr =
                    typeof bridge?.getChangeLog === 'function'
                        ? (bridge.getChangeLog() as Array<{
                              seq?: number;
                              id?: string;
                          }>)
                        : [];
                const lastChange = changeLogArr.length
                    ? changeLogArr[changeLogArr.length - 1]
                    : null;
                const collabLogArr =
                    typeof bridge?.getCollaborationLog === 'function'
                        ? (bridge.getCollaborationLog() as Array<{
                              id?: string;
                          }>)
                        : [];
                const lastCollab = collabLogArr.length
                    ? collabLogArr[collabLogArr.length - 1]
                    : null;
                const adapterLogIdEntries: string[] = [];
                const transportStates: Map<string, any> | undefined =
                    session?._transportStates;
                if (transportStates) {
                    for (const [docId, st] of transportStates) {
                        if (
                            (st?.kind === 'socket' ||
                                st?.kind === 'draining' ||
                                st?.kind === 'connecting') &&
                            st.adapter
                        ) {
                            adapterLogIdEntries.push(
                                `${docId}:${st.adapter?._appliedLogId ?? -1}`
                            );
                        }
                    }
                }
                const adapterLogIds = adapterLogIdEntries.sort().join(',');
                const revisionStamp = [
                    digestCache.mut,
                    changeLogArr.length,
                    lastChange?.seq ?? lastChange?.id ?? '',
                    collabLogArr.length,
                    lastCollab?.id ?? '',
                    bridge?.listLiveGlyphDocumentIds?.()?.length ?? -1,
                    bridge?._depsVersion ?? 0,
                    bridge?._glyphRevisionArrivals ?? 0,
                    bridge?._glyphRevisionClock ?? 0,
                    currentFont?.glyphs?.length ?? 0,
                    currentFont?.stations?.length ?? 0,
                    w.fontManager?.currentFont?.compileRequestVersion ?? 0,
                    pendingTargets.length,
                    pendingChecks.length,
                    hasCatchUpInFlight ? 1 : 0,
                    adapterLogIds
                ].join('|');
                if (
                    digestCache.revisionStamp === revisionStamp &&
                    digestCache.snapshotHash !== null &&
                    (effectiveDigestOnly ||
                        (skipSnapshotIfHash !== null &&
                            digestCache.snapshotHash === skipSnapshotIfHash) ||
                        digestCache.lastSnapshot !== null)
                ) {
                    return {
                        snapshot:
                            effectiveDigestOnly ||
                            (skipSnapshotIfHash !== null &&
                                digestCache.snapshotHash === skipSnapshotIfHash)
                                ? null
                                : (digestCache.lastSnapshot as FuzzSnapshot),
                        snapshotHash: digestCache.snapshotHash,
                        broken,
                        pendingTargets,
                        pendingChecks,
                        hasCatchUpInFlight,
                        roomMeta
                    };
                }
                const round = (value: unknown) =>
                    typeof value === 'number'
                        ? Math.round(value * 1000) / 1000
                        : value;
                const nodeOf = (node: any, dx = 0) => [
                    round(Number(node.x) + dx),
                    round(node.y),
                    String(node.nodetype ?? node.type ?? '').charAt(0),
                    node.smooth ? 1 : 0
                ];
                const componentOf = (
                    reference: string,
                    transform: any,
                    automatic: boolean,
                    dx = 0
                ) => {
                    const scale = (transform?.scale ?? [1, 1]).map(round);
                    const rotation = round(transform?.rotation ?? 0);
                    const skew = (transform?.skew ?? [0, 0]).map(round);
                    const rawTranslation = transform?.translation ?? [0, 0];
                    return {
                        reference,
                        translation: [
                            round(Number(rawTranslation[0] ?? 0) + dx),
                            round(rawTranslation[1] ?? 0)
                        ],
                        automatic,
                        ...(scale[0] !== 1 || scale[1] !== 1 ? { scale } : {}),
                        ...(rotation !== 0 ? { rotation } : {}),
                        ...(skew[0] !== 0 || skew[1] !== 0 ? { skew } : {})
                    };
                };
                // Model shapes, for drawings the model reaches.
                const shape = (item: any) => {
                    if (item.isComponent?.()) {
                        const component = item.asComponent();
                        return componentOf(
                            component.reference,
                            component.transform,
                            component.automaticAlignment === true
                        );
                    }
                    const path = item.asPath();
                    return {
                        nodes: (path?.nodes ?? []).map((n: any) => nodeOf(n)),
                        closed: path?.closed !== false
                    };
                };
                // Stored shapes, for layers outside glyph.drawings (background/free drawings).
                const rawShape = (item: any, dx = 0) =>
                    typeof item?.reference === 'string'
                        ? componentOf(
                              item.reference,
                              item.transform,
                              item.format_specific?.[
                                  'com.schriftgestalt.Glyphs.alignment'
                              ] === 1,
                              dx
                          )
                        : {
                              nodes: (item?.nodes ?? []).map((n: any) =>
                                  nodeOf(n, dx)
                              ),
                              closed: item?.closed !== false
                          };
                const anchorsOf = (anchors: any[], dx = 0) =>
                    (anchors ?? [])
                        .map((anchor: any) => [
                            anchor.name,
                            round(Number(anchor.x) + dx),
                            round(anchor.y)
                        ])
                        .sort((left: any, right: any) =>
                            String(left[0]).localeCompare(String(right[0]))
                        );
                const guidesOf = (guides: any[]) =>
                    (guides ?? [])
                        .map((guide: any) => [
                            String(guide?.name ?? ''),
                            round(guide?.pos?.x ?? 0),
                            round(guide?.pos?.y ?? 0),
                            round(guide?.pos?.angle ?? 0)
                        ])
                        .sort((left: any, right: any) =>
                            JSON.stringify(left).localeCompare(
                                JSON.stringify(right)
                            )
                        );
                const glyphs: Record<string, unknown> = {};
                const props: Record<string, unknown> = {};
                const kerning: Record<string, Record<string, number>> = {};
                const kerningRtl: Record<string, Record<string, number>> = {};
                const catalog: Record<string, number[]> = {};
                const font = w.currentFontModel;
                const allNames = [
                    ...names,
                    ...(font?.glyphs ?? [])
                        .map((glyph: any) => glyph.name)
                        .filter(
                            (name: string) =>
                                name.startsWith(newPrefix) &&
                                !names.includes(name)
                        )
                        .sort()
                ];
                const featureList = font?.features?.features ?? [];
                const feature = featureList.find(
                    (entry: any) => entry?.[0] === featureTag
                );
                const features: string | null = feature?.[1]?.code ?? null;
                const featureSet = {
                    tags: featureList.map((entry: any) => entry?.[0]),
                    code: Object.fromEntries(
                        featureList
                            .filter((entry: any) => entry?.[0] !== featureTag)
                            .map((entry: any) => [
                                entry[0],
                                entry[1]?.code ?? ''
                            ])
                    ),
                    automatic: Object.fromEntries(
                        featureList.map((entry: any) => [
                            entry?.[0],
                            Boolean(entry?.[1]?.automatic)
                        ])
                    ),
                    prefixes: Object.fromEntries(
                        Object.entries(font?.features?.prefixes ?? {}).map(
                            ([name, value]: [string, any]) => [
                                name,
                                value?.code
                            ]
                        )
                    ),
                    classes: Object.fromEntries(
                        Object.entries(font?.features?.classes ?? {}).map(
                            ([name, value]: [string, any]) => [
                                name,
                                value?.code
                            ]
                        )
                    )
                };
                const sortedGroups = (
                    groups: Record<string, string[]> | undefined
                ) =>
                    Object.fromEntries(
                        Object.entries(groups ?? {})
                            .filter(([, members]) => members?.length)
                            .sort(([left], [right]) =>
                                left.localeCompare(right)
                            )
                            .map(([name, members]) => [
                                name,
                                [...members].sort()
                            ])
                    );
                const groups = {
                    first: sortedGroups(font?.first_kern_groups),
                    second: sortedGroups(font?.second_kern_groups)
                };
                for (const name of allNames) {
                    const glyph = font?.findGlyph?.(name);
                    catalog[name] = [...(glyph?.codepoints ?? [])].sort(
                        (left: number, right: number) => left - right
                    );
                    if (!glyph) {
                        glyphs[name] = null;
                        props[name] = null;
                        continue;
                    }
                    const docId = bridge?.glyphDocumentIdForName?.(name);
                    // On a glyph rename, `catalog:0` can update the model ahead of
                    // the resident `glyph:<id>` shard's HTTP catch-up. Include the
                    // resident shard's stored Y.Doc name so `converge()` waits for
                    // the shard catch-up before compiling the worker document set.
                    const shardName =
                        docId &&
                        bridge?.hasResidentGlyphDocument?.(docId) === true
                            ? (bridge
                                  .getDocumentInstance?.(docId)
                                  ?.getMap?.('glyph')
                                  ?.get?.('name') ?? null)
                            : name;
                    const layers: any[] =
                        glyph.data?.layers ?? glyph.toJSON?.()?.layers ?? [];
                    const drawingById = new Map<string, any>();
                    for (const item of glyph.drawings ?? []) {
                        if (item?.id) {
                            drawingById.set(item.id, item);
                        }
                    }
                    glyphs[name] = Object.fromEntries(
                        layers.map((layer) => {
                            const drawing = drawingById.get(layer.id);
                            const rawDx = drawing
                                ? 0
                                : Number.isFinite(Number(layer?.offset))
                                  ? Number(layer.offset)
                                  : 0;
                            return [
                                layer.id,
                                {
                                    width: round(drawing?.width ?? layer.width),
                                    shapes: drawing
                                        ? (drawing.shapes ?? []).map(shape)
                                        : (layer.shapes ?? []).map(
                                              (item: any) =>
                                                  rawShape(item, rawDx)
                                          ),
                                    anchors: anchorsOf(
                                        drawing
                                            ? drawing.anchors
                                            : layer.anchors,
                                        rawDx
                                    ),
                                    guides: guidesOf(
                                        drawing ? drawing.guides : layer.guides
                                    )
                                }
                            ];
                        })
                    );
                    props[name] = {
                        shardName,
                        category: glyph.category ?? null,
                        production_name: glyph.production_name ?? null,
                        exported: glyph.exported !== false,
                        leftMetricsKey: glyph.leftMetricsKey ?? null,
                        rightMetricsKey: glyph.rightMetricsKey ?? null,
                        variations: (glyph.featureVariations ?? [])
                            .map((variation: any) => {
                                const rules = variation.axisRules;
                                if (!Array.isArray(rules)) {
                                    return JSON.stringify(rules ?? null);
                                }
                                return JSON.stringify(
                                    rules.map((rule: any) =>
                                        rule && typeof rule === 'object'
                                            ? Object.fromEntries(
                                                  Object.keys(rule)
                                                      .sort()
                                                      .map((k) => [k, rule[k]])
                                              )
                                            : rule
                                    )
                                );
                            })
                            .sort(),
                        layers: Object.fromEntries(
                            layers.map((layer) => {
                                const drawing = drawingById.get(layer.id);
                                return [
                                    layer.id,
                                    [
                                        layer.is_background === true
                                            ? 'background'
                                            : (layer.master?.type ?? 'none'),
                                        layer.master?.master ?? null,
                                        layer.location
                                            ? Object.fromEntries(
                                                  Object.entries(
                                                      layer.location
                                                  ).sort(([left], [right]) =>
                                                      left.localeCompare(right)
                                                  )
                                              )
                                            : null,
                                        layer.background_layer_id ?? null,
                                        drawing?.leftMetricsKey ??
                                            layer.format_specific?.[
                                                'com.schriftgestalt.Glyphs.metricLeft'
                                            ] ??
                                            null,
                                        drawing?.rightMetricsKey ??
                                            layer.format_specific?.[
                                                'com.schriftgestalt.Glyphs.metricRight'
                                            ] ??
                                            null
                                    ]
                                ];
                            })
                        )
                    };
                }
                for (const station of font?.stations ?? []) {
                    kerning[station.id] = { ...(station.kerning ?? {}) };
                    kerningRtl[station.id] = { ...(station.kerning_rtl ?? {}) };
                }
                const sortedPairs = (pairs: Record<string, number>) =>
                    Object.fromEntries(
                        Object.entries(pairs)
                            .filter(([, value]) => value != null)
                            .sort(([left], [right]) =>
                                left.localeCompare(right)
                            )
                            .map(([pair, value]) => [
                                pair,
                                round(value) as number
                            ])
                    );
                for (const stationId of Object.keys(kerning)) {
                    kerning[stationId] = sortedPairs(kerning[stationId]);
                    kerningRtl[stationId] = sortedPairs(kerningRtl[stationId]);
                }
                const plainDefined = (value: unknown): unknown => {
                    if (value === undefined || value === null) {
                        return null;
                    }
                    if (typeof value !== 'object') {
                        return value;
                    }
                    if (Array.isArray(value)) {
                        return value.map((item) =>
                            item === undefined ? null : plainDefined(item)
                        );
                    }
                    const out: Record<string, unknown> = {};
                    for (const [key, item] of Object.entries(
                        value as Record<string, unknown>
                    )) {
                        if (item !== undefined) {
                            out[key] = plainDefined(item);
                        }
                    }
                    return out;
                };
                const fontRaw = font?.data ?? font;
                const fontData = {
                    axes: (font?.axes ?? []).map((axis: any) => [
                        axis.tag ?? null,
                        axis.min ?? null,
                        axis.default ?? null,
                        axis.max ?? null,
                        Boolean(axis.hidden),
                        plainDefined(
                            Array.isArray(axis.map) && axis.map.length > 0
                                ? axis.map
                                : null
                        )
                    ]),
                    stations: (font?.stations ?? []).map((station: any) => {
                        const raw = station.data ?? station;
                        return {
                            id: raw.id ?? null,
                            name: plainDefined(raw.name),
                            location: plainDefined(raw.location),
                            metrics: plainDefined(raw.metrics),
                            guides: guidesOf(raw.guides)
                        };
                    }),
                    instances: (font?.instances ?? []).map((instance: any) => {
                        const raw = instance.data ?? instance;
                        return {
                            id: raw.id ?? null,
                            name: plainDefined(raw.name),
                            location: plainDefined(raw.location),
                            linked_style: raw.linked_style ?? null,
                            variable: Boolean(raw.variable)
                        };
                    }),
                    info: {
                        version: plainDefined(fontRaw?.version),
                        designer: plainDefined(fontRaw?.names?.designer),
                        vendor:
                            fontRaw?.custom_ot_values?.os2_vendor_id ?? null,
                        note: fontRaw?.note ?? null,
                        custom_ot_values: (() => {
                            const rawOt = plainDefined(
                                fontRaw?.custom_ot_values
                            ) as Record<string, unknown> | null;
                            if (!rawOt || typeof rawOt !== 'object') {
                                return null;
                            }
                            const keys = Object.keys(rawOt).sort();
                            if (!keys.length) {
                                return null;
                            }
                            return Object.fromEntries(
                                keys.map((k) => [k, rawOt[k]])
                            );
                        })(),
                        variation_sequences:
                            plainDefined(fontRaw?.variation_sequences) ?? null,
                        cross_axis_mappings:
                            plainDefined(fontRaw?.cross_axis_mappings) ?? null,
                        format_specific: (() => {
                            const rawFs = plainDefined(
                                fontRaw?.format_specific
                            ) as Record<string, unknown> | null;
                            if (!rawFs || typeof rawFs !== 'object') {
                                return null;
                            }
                            const keys = Object.keys(rawFs)
                                .filter(
                                    (k) =>
                                        k !== 'com.counterpunch.cloud' &&
                                        k !== 'space.counterpunch.cloud' &&
                                        k !==
                                            'org.context.fonteditor.display_string' &&
                                        k !== 'com.counterpunch.tabs' &&
                                        k !==
                                            'com.schriftgestalt.Glyphs.displayStrings' &&
                                        rawFs[k] !== null
                                )
                                .sort();
                            if (!keys.length) {
                                return null;
                            }
                            return Object.fromEntries(
                                keys.map((k) => [k, rawFs[k]])
                            );
                        })()
                    }
                };
                const depsEdges: Record<string, Record<string, string>> = {};
                const depsMap = bridge?.depsDoc?.getMap?.('deps');
                const rawEdgesMap = depsMap?.get?.('edges');
                if (rawEdgesMap && typeof rawEdgesMap.forEach === 'function') {
                    const nameById: Map<string, string> =
                        w.changeBridge?._glyphNameById ?? new Map();
                    const labelOf = (glyphId: string) =>
                        nameById.get(glyphId) ?? `id:${glyphId}`;
                    const unsorted: Array<[string, Record<string, string>]> =
                        [];
                    rawEdgesMap.forEach((value: any, sourceId: string) => {
                        if (!value || typeof value.forEach !== 'function') {
                            return;
                        }
                        const targetEntries: Array<[string, string]> = [];
                        value.forEach((kind: unknown, targetId: string) => {
                            if (
                                kind === 'component' ||
                                kind === 'metrics-key' ||
                                kind === 'both'
                            ) {
                                targetEntries.push([labelOf(targetId), kind]);
                            }
                        });
                        if (targetEntries.length) {
                            targetEntries.sort(([a], [b]) =>
                                a.localeCompare(b)
                            );
                            unsorted.push([
                                labelOf(sourceId),
                                Object.fromEntries(targetEntries)
                            ]);
                        }
                    });
                    unsorted.sort(([a], [b]) => a.localeCompare(b));
                    for (const [source, targets] of unsorted) {
                        depsEdges[source] = targets;
                    }
                }
                const snapshot = {
                    glyphs,
                    props,
                    kerning,
                    kerningRtl,
                    features,
                    featureSet,
                    groups,
                    catalog,
                    font: fontData,
                    deps: depsEdges
                };
                // Canonical flattened key→value map matching Node's `flatten()`
                // bit-for-bit, sorted by key and SHA-256 hashed so peer windows
                // can prove exact convergence without transferring full snapshots
                // over CDP on every poll.
                const flattened: Record<string, string> = {};
                for (const [name, layers] of Object.entries(snapshot.glyphs)) {
                    flattened[`glyph:${name}`] = JSON.stringify(
                        layers !== null
                    );
                    for (const [id, drawing] of Object.entries(
                        (layers ?? {}) as Record<string, unknown>
                    )) {
                        flattened[`${name}/${id}`] = JSON.stringify(drawing);
                    }
                    const glyphProps = snapshot.props[name] as
                        { layers?: Record<string, unknown> } | null | undefined;
                    flattened[`props:${name}`] = JSON.stringify(
                        glyphProps
                            ? {
                                  ...glyphProps,
                                  layers: Object.fromEntries(
                                      Object.entries(
                                          glyphProps.layers ?? {}
                                      ).sort(([left], [right]) =>
                                          left.localeCompare(right)
                                      )
                                  )
                              }
                            : null
                    );
                }
                for (const id of Object.keys(snapshot.kerning)) {
                    flattened[`kern:${id}`] = JSON.stringify(
                        snapshot.kerning[id] ?? {}
                    );
                    flattened[`kernrtl:${id}`] = JSON.stringify(
                        snapshot.kerningRtl[id] ?? {}
                    );
                }
                for (const [name, codepoints] of Object.entries(
                    snapshot.catalog
                )) {
                    flattened[`cp:${name}`] = JSON.stringify(codepoints ?? []);
                }
                flattened.groups = JSON.stringify(snapshot.groups);
                flattened.features = JSON.stringify(snapshot.features);
                flattened.featureset = JSON.stringify(snapshot.featureSet);
                flattened.deps = JSON.stringify(snapshot.deps);
                for (const [part, value] of Object.entries(snapshot.font)) {
                    flattened[`font:${part}`] = JSON.stringify(value);
                }
                const canonical = Object.keys(flattened)
                    .sort()
                    .map((k) => `${k}\0${flattened[k]}`)
                    .join('\u0001');
                const mutBeforeHash = digestCache.mut;
                let h1 = 0x811c9dc5;
                let h2 = 0x050c5d1f;
                for (let i = 0; i < canonical.length; i += 1) {
                    const c = canonical.charCodeAt(i);
                    h1 ^= c & 0xff;
                    h1 = Math.imul(h1, 0x01000193);
                    h2 ^= (c >>> 8) ^ (c & 0xff);
                    h2 = Math.imul(h2, 0x01000193);
                }
                const snapshotHash = `fnv64:${canonical.length}:${(h1 >>> 0).toString(16).padStart(8, '0')}${(h2 >>> 0).toString(16).padStart(8, '0')}`;
                if (digestCache.mut === mutBeforeHash) {
                    digestCache.revisionStamp = revisionStamp;
                    digestCache.snapshotHash = snapshotHash;
                    if (!effectiveDigestOnly) {
                        digestCache.lastSnapshot = snapshot;
                    }
                }
                return {
                    snapshot:
                        effectiveDigestOnly ||
                        (skipSnapshotIfHash !== null &&
                            snapshotHash === skipSnapshotIfHash)
                            ? null
                            : snapshot,
                    snapshotHash,
                    broken,
                    pendingTargets,
                    pendingChecks,
                    hasCatchUpInFlight,
                    roomMeta
                };
            };
            digestCache.readHash = () =>
                w.__fuzzConvergeDigestCache === digestCache &&
                w.patchSyncEngine === bridge
                    ? Promise.resolve(readOnce(true).snapshotHash)
                    : Promise.resolve(null);
            const hasAwaitWait = Boolean(
                awaitHashChange && awaitHashChange.timeoutMs > 0
            );
            let result = readOnce(undefined, hasAwaitWait);
            if (hasAwaitWait && awaitHashChange) {
                const isSatisfied = (r: typeof result): boolean => {
                    if (r.broken.length > 0) {
                        return true;
                    }
                    if (r.pendingTargets.length > 0) {
                        return false;
                    }
                    if (r.hasCatchUpInFlight) {
                        return false;
                    }
                    if (awaitHashChange.expectedHash) {
                        return r.snapshotHash === awaitHashChange.expectedHash;
                    }
                    if (awaitHashChange.fromHash) {
                        return (
                            r.snapshotHash !== null &&
                            r.snapshotHash !== awaitHashChange.fromHash
                        );
                    }
                    return true;
                };
                const deadline = performance.now() + awaitHashChange.timeoutMs;
                while (!isSatisfied(result)) {
                    const remaining = deadline - performance.now();
                    if (remaining <= 0) {
                        result = readOnce(undefined, false);
                        break;
                    }
                    const tickMs = Math.min(15, Math.max(1, remaining));
                    await new Promise<void>((resolve) => {
                        let done = false;
                        const finish = () => {
                            if (done) return;
                            done = true;
                            clearTimeout(timer);
                            digestCache!.waiters.delete(finish);
                            resolve();
                        };
                        digestCache!.waiters.add(finish);
                        const timer = setTimeout(finish, tickMs);
                    });
                    result = readOnce(undefined, true);
                }
            }
            if (
                flushPendingChecksWhenMatched &&
                result.broken.length === 0 &&
                result.pendingTargets.length === 0 &&
                !result.hasCatchUpInFlight &&
                result.pendingChecks.length > 0 &&
                (!awaitHashChange?.expectedHash ||
                    result.snapshotHash === awaitHashChange.expectedHash)
            ) {
                const preview = w.remoteCascadePreview;
                const repaired = preview?.flushPendingChecks?.();
                const remainingChecks = preview?.pendingChecks?.length ?? 0;
                const remainingTargets = preview?.pendingTargets?.length ?? 0;
                if (
                    repaired === 0 &&
                    remainingChecks === 0 &&
                    remainingTargets === 0
                ) {
                    result.pendingChecks = [];
                } else {
                    result = readOnce(undefined, false);
                }
            }
            if (result.snapshot !== null && !retainPostCommitSnapshot) {
                digestCache.lastSnapshot = null;
            }
            return result;
        },
        {
            names: FUZZ_GLYPHS,
            featureTag: FUZZ_FEATURE_TAG,
            newPrefix: FUZZ_NEW_GLYPH_PREFIX,
            includeRoomMeta: options?.includeRoomMeta === true,
            digestOnly: options?.digestOnly === true,
            skipSnapshotIfHash: options?.skipSnapshotIfHash ?? null,
            skipSnapshotWhenPending: options?.skipSnapshotWhenPending === true,
            awaitHashChange: options?.awaitHashChange ?? null,
            flushPendingChecksWhenMatched:
                options?.flushPendingChecksWhenMatched === true,
            retainPostCommitSnapshot: options?.retainPostCommitSnapshot === true
        }
    );
}

export async function readFuzzSnapshot(page: Page): Promise<FuzzSnapshot> {
    return (await readFuzzConvergeState(page)).snapshot;
}

export type FuzzWindowPrepOpenRequest = {
    text: string;
    name: string;
    location: number;
    targetStationId: FuzzStationId;
    awaitOpenMs?: number;
};

export type FuzzWindowPrepResult = {
    openedSelected: string | null;
    glyphRoomChanged: boolean;
    isIdle: boolean;
    unsettledLive: string[] | null;
    liveGlyphs: string[];
    unsettledWork: string[];
    glyphNameEntries: Array<[string, string]> | null;
    layoutIds: string[] | null;
    roomSession: { roomUrl: string; assetId: string } | null;
};

/**
 * Single CSP-safe `page.evaluate` that optionally opens a target glyph/station,
 * primes uncached overview tiles, and collects traffic-settle / room metadata.
 * Shared by `openFuzzGlyph` and `beginTrafficMeasure` so both keep the exact
 * same open sequence and `notifyActiveEditorGlyphRoom()` ordering (FH-22).
 */
export async function runFuzzWindowPrep(
    page: Page,
    options: {
        openRequest?: FuzzWindowPrepOpenRequest | null;
        paintNames?: string[] | null;
        collectTrafficState?: boolean;
        includeMeta?: boolean;
        roomMetricsLabel?: string | null;
    }
): Promise<FuzzWindowPrepResult> {
    return page.evaluate(
        async ({
            openRequest,
            paintNames,
            collectTrafficState,
            includeMeta,
            roomMetricsLabel
        }) => {
            const w = window as any;
            if (roomMetricsLabel !== undefined) {
                w.__counterpunchCloudMetrics?.setCloudRoomMetricsLabel?.(
                    roomMetricsLabel
                );
            }
            let openedSelected: string | null = null;
            let glyphRoomChanged = false;
            if (openRequest) {
                const canvas = w.glyphCanvas;
                const editor = canvas.textRunEditor;
                const axes = canvas.axesManager;
                if (
                    editor.textBuffer === openRequest.text &&
                    canvas.outlineEditor?.active === true &&
                    canvas.outlineEditor?.currentGlyphName ===
                        openRequest.name &&
                    canvas.outlineEditor?.selectedDrawingId ===
                        openRequest.targetStationId &&
                    Number(axes?.variationSettings?.wght) ===
                        openRequest.location
                ) {
                    openedSelected = openRequest.targetStationId;
                } else {
                    if (editor.textBuffer !== openRequest.text) {
                        editor.setTextBuffer(openRequest.text);
                        await editor.shapeText?.(true);
                    }
                    const glyphChanged =
                        canvas.outlineEditor?.active !== true ||
                        canvas.outlineEditor?.currentGlyphName !==
                            openRequest.name;
                    if (glyphChanged) {
                        glyphRoomChanged = true;
                        const index = (editor.glyphNameBuffer ?? []).indexOf(
                            openRequest.name
                        );
                        if (index >= 0) {
                            await editor.selectGlyphByIndex(index, true);
                        }
                        canvas.outlineEditor.active = true;
                        canvas.outlineEditor.currentGlyphName =
                            openRequest.name;
                        w.fontManager?.notifyActiveEditorGlyphRoom?.();
                    }
                    const locationChanged =
                        Number(axes?.variationSettings?.wght) !==
                        openRequest.location;
                    if (locationChanged) {
                        axes?.setVariation?.('wght', openRequest.location);
                        axes?.call?.(
                            'onSliderChange',
                            'wght',
                            openRequest.location
                        );
                    }
                    await canvas.outlineEditor.autoSelectMatchingDrawing?.({
                        skipRender: true
                    });
                    if (
                        glyphChanged ||
                        locationChanged ||
                        canvas.outlineEditor.selectedDrawingId !==
                            openRequest.targetStationId
                    ) {
                        await canvas.doUIUpdateAsync?.();
                    }
                    if (
                        canvas.outlineEditor.selectedDrawingId !==
                        openRequest.targetStationId
                    ) {
                        await canvas.outlineEditor.autoSelectMatchingDrawing?.({
                            skipRender: true
                        });
                        await canvas.doUIUpdateAsync?.();
                    }
                    const readOpenedSelected = (): string | null =>
                        canvas.outlineEditor?.currentGlyphName ===
                        openRequest.name
                            ? canvas.outlineEditor.selectedDrawingId
                            : null;
                    openedSelected = readOpenedSelected();
                    const awaitOpenMs = openRequest.awaitOpenMs ?? 0;
                    if (
                        openedSelected !== openRequest.targetStationId &&
                        awaitOpenMs > 0
                    ) {
                        // FS-52: Wait in-page for outlineEditor selection to
                        // settle before falling back to Node-side expect.poll.
                        openedSelected = await new Promise<string | null>(
                            (resolve) => {
                                let done = false;
                                const events = [
                                    'editingFontCompiled',
                                    'fontModelSync',
                                    'glyphChanged'
                                ] as const;
                                const finish = (sel: string | null) => {
                                    if (done) return;
                                    done = true;
                                    for (const ev of events) {
                                        window.removeEventListener(ev, check);
                                    }
                                    clearInterval(pollTimer);
                                    clearTimeout(timeoutTimer);
                                    resolve(sel);
                                };
                                const check = () => {
                                    const sel = readOpenedSelected();
                                    if (sel === openRequest.targetStationId) {
                                        finish(sel);
                                    }
                                };
                                for (const ev of events) {
                                    window.addEventListener(ev, check);
                                }
                                const pollTimer = setInterval(check, 15);
                                const timeoutTimer = setTimeout(
                                    () => finish(readOpenedSelected()),
                                    Math.max(50, awaitOpenMs)
                                );
                                check();
                            }
                        );
                    }
                }
            }
            if (!collectTrafficState) {
                return {
                    openedSelected,
                    isIdle: true,
                    unsettledLive: null,
                    liveGlyphs: [],
                    unsettledWork: [],
                    glyphNameEntries: null,
                    layoutIds: null,
                    roomSession: null
                };
            }
            if (paintNames?.length) {
                const overview = w.glyphOverviewInstance;
                const tiles = overview?.tiles;
                if (tiles) {
                    if (!(
                        tiles.size >= paintNames.length &&
                        overview?.hasAnyRenderedTile?.() === true
                    )) {
                        const cachedNames = new Set<string>();
                        for (const tile of tiles.values()) {
                            if (tile?.glyphName && tile.cachedData) {
                                cachedNames.add(tile.glyphName);
                            }
                        }
                        const uncached = paintNames.filter(
                            (name: string) => !cachedNames.has(name)
                        );
                        if (uncached.length) {
                            await overview?.refreshChangedGlyphTiles?.(
                                uncached
                            );
                        }
                    }
                } else {
                    await overview?.refreshChangedGlyphTiles?.(paintNames);
                }
            }
            // FH-22: notify active editor glyph room strictly before waiting
            // for pending commits and settling live documents.
            w.fontManager?.notifyActiveEditorGlyphRoom?.();
            await w.patchSyncEngine?.waitForPendingCloudCommits?.();
            const plugin = w.cloudPlugin;
            const checkIdle = (): boolean => {
                const assetId = plugin?.activeAssetId;
                return (
                    !!plugin &&
                    !!assetId &&
                    plugin.connectionStatus === 'connected' &&
                    plugin.getAssetPendingSyncCount(assetId) === 0
                );
            };
            // FS-37: Event-driven in-page idle wait (up to 1500ms) woken by
            // `cloudConnectionStatusChanged` + 25ms fallback before settling
            // live documents, avoiding redundant Node-side waitForCloudLiveIdle.
            let isIdle = checkIdle();
            if (!isIdle && plugin) {
                isIdle = await new Promise<boolean>((resolve) => {
                    let done = false;
                    const finish = (ok: boolean) => {
                        if (done) return;
                        done = true;
                        window.removeEventListener(
                            'cloudConnectionStatusChanged',
                            check
                        );
                        clearInterval(pollTimer);
                        clearTimeout(timeoutTimer);
                        resolve(ok);
                    };
                    const check = () => {
                        if (checkIdle()) finish(true);
                    };
                    window.addEventListener(
                        'cloudConnectionStatusChanged',
                        check
                    );
                    const pollTimer = setInterval(check, 25);
                    const timeoutTimer = setTimeout(
                        () => finish(checkIdle()),
                        1500
                    );
                    check();
                });
            }
            const session = plugin?._liveSession;
            let unsettledLive: string[] | null = isIdle
                ? ((await session?.settleLiveDocuments?.()) ?? [])
                : null;
            if (isIdle && unsettledLive && unsettledLive.length > 0) {
                // FS-52: Event-driven settleLiveDocuments wait woken by
                // cloudConnectionStatusChanged (15ms fallback).
                unsettledLive = await new Promise<string[]>((resolve) => {
                    let done = false;
                    let inFlight = false;
                    let rerun = false;
                    let latest = unsettledLive!;
                    const finish = (items: string[]) => {
                        if (done) return;
                        done = true;
                        window.removeEventListener(
                            'cloudConnectionStatusChanged',
                            trigger
                        );
                        clearInterval(pollTimer);
                        clearTimeout(timeoutTimer);
                        resolve(items);
                    };
                    const runCheck = async () => {
                        if (done) return;
                        if (inFlight) {
                            rerun = true;
                            return;
                        }
                        inFlight = true;
                        try {
                            latest =
                                (await session?.settleLiveDocuments?.()) ?? [];
                            if (latest.length === 0) {
                                finish(latest);
                                return;
                            }
                        } finally {
                            inFlight = false;
                        }
                        if (rerun && !done) {
                            rerun = false;
                            void runCheck();
                        }
                    };
                    const trigger = () => {
                        void runCheck();
                    };
                    window.addEventListener(
                        'cloudConnectionStatusChanged',
                        trigger
                    );
                    const pollTimer = setInterval(trigger, 15);
                    const timeoutTimer = setTimeout(() => finish(latest), 1500);
                    trigger();
                });
            }
            const bridge = w.changeBridge;
            const liveIds: string[] = session?.liveDocumentIds?.() ?? [];
            const liveGlyphs = liveIds
                .filter((id) => id.startsWith('glyph:'))
                .map(
                    (id) =>
                        bridge?._glyphNameById?.get(
                            id.slice('glyph:'.length)
                        ) ?? id
                );
            const preview = w.remoteCascadePreview;
            const catchUpWork: string[] = [];
            const catchUpStates: Map<string, any> | undefined =
                plugin?._glyphCatchUpStates;
            if (catchUpStates) {
                for (const [docId, st] of catchUpStates) {
                    if (st?.kind === 'in-flight') {
                        catchUpWork.push(`catch-up ${docId}`);
                        if (st.rerunAfter) {
                            catchUpWork.push(`catch-up again ${docId}`);
                        }
                    } else if (st?.kind === 'rerun-queued') {
                        catchUpWork.push(`catch-up again ${docId}`);
                    } else if (
                        st?.kind === 'pending-retry' &&
                        (st.queuedForRetry || st.attempts > 0)
                    ) {
                        catchUpWork.push(`catch-up retry ${docId}`);
                    }
                }
            }
            const unsettledWork = [
                ...catchUpWork,
                ...(preview?.pendingTargets ?? []).map(
                    (target: { glyphName: string; layerId: string }) =>
                        `preview ${target.glyphName}/${target.layerId}`
                ),
                ...(preview?.pendingChecks ?? []).map(
                    (glyphName: string) => `check ${glyphName}`
                )
            ];
            return {
                openedSelected,
                glyphRoomChanged,
                isIdle,
                unsettledLive,
                liveGlyphs,
                unsettledWork,
                glyphNameEntries: includeMeta
                    ? ([...(bridge?._glyphNameById ?? new Map())] as Array<
                          [string, string]
                      >)
                    : null,
                layoutIds: includeMeta
                    ? ((w.patchSyncEngine?.layoutDocumentIds?.() ??
                          []) as string[])
                    : null,
                roomSession:
                    includeMeta &&
                    session?._roomUrl &&
                    session?._options?.assetId
                        ? {
                              roomUrl: session._roomUrl as string,
                              assetId: session._options.assetId as string
                          }
                        : null
            };
        },
        {
            openRequest: options.openRequest ?? null,
            paintNames: options.paintNames ?? null,
            collectTrafficState: options.collectTrafficState === true,
            includeMeta: options.includeMeta === true,
            ...(options.roomMetricsLabel !== undefined
                ? { roomMetricsLabel: options.roomMetricsLabel }
                : {})
        }
    );
}

/**
 * Put the fuzz text in this window and open `glyphName` in the editor at
 * `masterId`’s location, so an edit lands in that master’s layer and its
 * history belongs to this glyph, as when a person edits it.
 */
export async function openFuzzGlyph(
    page: Page,
    glyphName: string,
    stationId: FuzzStationId
) {
    const wght = FUZZ_STATIONS.find(
        (station) => station.id === stationId
    )!.wght;
    const { openedSelected: selected } = await runFuzzWindowPrep(page, {
        openRequest: {
            text: FUZZ_TEXT,
            name: glyphName,
            location: wght,
            targetStationId: stationId,
            awaitOpenMs: 1500
        }
    });
    if (selected === stationId) {
        return;
    }
    await expect
        .poll(
            () =>
                page.evaluate(
                    ({ name }) => {
                        const editor = (window as any).glyphCanvas
                            ?.outlineEditor;
                        return editor?.currentGlyphName === name
                            ? editor.selectedDrawingId
                            : null;
                    },
                    { name: glyphName }
                ),
            {
                timeout: 15000,
                intervals: [25, 50, 100, 200],
                message: `open ${glyphName} at ${stationId}`
            }
        )
        .toBe(stationId)
        .catch(async (error) => {
            const state = await page.evaluate(
                ({ name }) => {
                    const w = window as any;
                    const canvas = w.glyphCanvas;
                    const editor = canvas?.outlineEditor;
                    return {
                        inText: (
                            canvas?.textRunEditor?.glyphNameBuffer ?? []
                        ).includes(name),
                        shaped: canvas?.textRunEditor?.glyphNameBuffer ?? null,
                        text: canvas?.textRunEditor?.textBuffer ?? null,
                        modelHas: !!w.currentFontModel?.findGlyph?.(name),
                        currentGlyph: editor?.currentGlyphName ?? null,
                        selectedDrawing: editor?.selectedDrawingId ?? null,
                        location: canvas?.axesManager?.variationSettings ?? null
                    };
                },
                { name: glyphName }
            );
            throw new Error(
                `${error instanceof Error ? error.message : String(error)}\n${JSON.stringify(state)}\n${(
                    await describeGlyphLayers(page, [glyphName])
                ).join('\n')}`
            );
        });
}

export type FuzzEdit =
    | {
          kind: 'outline';
          glyph: string;
          master: FuzzStationId;
          shape: number;
          node: number;
          dx: number;
          dy: number;
      }
    | {
          kind: 'anchor';
          glyph: string;
          master: FuzzStationId;
          anchor: string;
          dx: number;
          dy: number;
      }
    | { kind: 'width'; glyph: string; master: FuzzStationId; dw: number }
    | {
          kind: 'align';
          glyph: string;
          master: FuzzStationId;
          automatic: boolean;
      }
    | {
          kind: 'kern';
          master: FuzzStationId;
          pair: string;
          value: number;
          rtl?: boolean;
      }
    | {
          kind: 'kern-delete';
          master: FuzzStationId;
          pair: string;
          rtl?: boolean;
      }
    | {
          kind: 'kern-group';
          master: FuzzStationId;
          glyph: string;
          group: string;
          include: boolean;
          side?: 'first' | 'second';
      }
    | ExtendedFuzzEdit
    | { kind: 'feature'; master: FuzzStationId; value: number }
    | { kind: 'unicode'; master: FuzzStationId; glyph: string; add: boolean }
    | {
          kind: 'undo' | 'redo';
          glyph: string;
          master: FuzzStationId;
          historyTargetKey?: string | null;
      };

/**
 * Edits beyond the first ten kinds: outline structure, transforms,
 * keyboard nudges, components, anchors, glyph properties and metrics keys,
 * free, background and variation drawings, glyphs added, renamed and
 * deleted, kerning groups, the feature list, prefixes and classes, station
 * metrics, instances and font info. Structural edits change every drawing
 * of the glyph alike, so the glyph stays compatible.
 */
export type ExtendedFuzzEdit =
    | {
          kind: 'node-insert' | 'node-remove' | 'smooth';
          glyph: string;
          master: FuzzStationId;
          shape: number;
          node: number;
      }
    | {
          kind: 'segment-curve';
          glyph: string;
          master: FuzzStationId;
          shape: number;
          segment: number;
          bow: number;
      }
    | {
          kind: 'contour-add';
          glyph: string;
          master: FuzzStationId;
          rect: [number, number, number, number];
          quadratic?: boolean;
      }
    | {
          kind: 'path-boolean';
          glyph: string;
          master: FuzzStationId;
          op: 'union' | 'difference';
          rects: [
              [number, number, number, number],
              [number, number, number, number]
          ];
      }
    | {
          kind: 'contour-remove' | 'contour-reverse';
          glyph: string;
          master: FuzzStationId;
          shape: number;
      }
    | {
          kind: 'contour-open';
          glyph: string;
          master: FuzzStationId;
          shape: number;
          closed: boolean;
      }
    | {
          kind: 'transform';
          glyph: string;
          master: FuzzStationId;
          op: 'scale' | 'rotate' | 'flip';
      }
    | {
          kind: 'nudge';
          glyph: string;
          master: FuzzStationId;
          target: 'point' | 'anchor' | 'component';
          shape: number;
          index: number;
          key: 'ArrowLeft' | 'ArrowRight' | 'ArrowUp' | 'ArrowDown';
          shift: boolean;
      }
    | {
          kind: 'component-add';
          glyph: string;
          master: FuzzStationId;
          reference: string;
          x: number;
          y: number;
      }
    | {
          kind: 'component-remove' | 'component-decompose';
          glyph: string;
          master: FuzzStationId;
          shape: number;
      }
    | {
          kind: 'component-swap';
          glyph: string;
          master: FuzzStationId;
          shape: number;
          reference: string;
      }
    | {
          kind: 'component-transform';
          glyph: string;
          master: FuzzStationId;
          shape: number;
          dx: number;
          dy: number;
          scale: number;
          scaleY?: number;
          rotation?: number;
          skew?: [number, number];
      }
    | {
          kind: 'shape-reorder';
          glyph: string;
          master: FuzzStationId;
          shape: number;
          command: 'forward' | 'backward';
      }
    | {
          kind: 'guide';
          scope: 'drawing' | 'station';
          glyph?: string;
          master: FuzzStationId;
          op: 'add' | 'move' | 'remove';
          index: number;
          name: string;
          x: number;
          y: number;
          angle: number;
      }
    | {
          kind: 'anchor-add';
          glyph: string;
          master: FuzzStationId;
          name: string;
          x: number;
          y: number;
      }
    | {
          kind: 'anchor-remove';
          glyph: string;
          master: FuzzStationId;
          name: string;
      }
    | {
          kind: 'anchor-rename';
          glyph: string;
          master: FuzzStationId;
          name: string;
          to: string;
      }
    | {
          kind: 'glyph-property';
          glyph: string;
          master: FuzzStationId;
          property: 'category' | 'production_name' | 'exported';
          value: string | boolean | null;
      }
    | {
          kind: 'metrics-key';
          glyph: string;
          master: FuzzStationId;
          side: 'left' | 'right';
          value: string | null;
          scope?: 'glyph' | 'drawing';
      }
    | {
          kind: 'free-drawing';
          glyph: string;
          master: FuzzStationId;
          op: 'add' | 'remove' | 'edit' | 'relocate';
          wght: number;
          drawing: string | null;
          dx: number;
          dy: number;
      }
    | {
          kind: 'background';
          glyph: string;
          master: FuzzStationId;
          op: 'add' | 'edit' | 'clear';
          dx: number;
          dy: number;
      }
    | {
          kind: 'variation';
          glyph: string;
          master: FuzzStationId;
          op: 'add' | 'remove' | 'edit';
          min: number;
          dx: number;
          dy: number;
      }
    | {
          kind: 'glyph-add' | 'glyph-delete';
          master: FuzzStationId;
          name: string;
      }
    | {
          kind: 'glyph-rename';
          master: FuzzStationId;
          name: string;
          to: string;
      }
    | {
          kind: 'kern-group-delete';
          master: FuzzStationId;
          side: 'first' | 'second';
          group: string;
      }
    | {
          kind: 'feature-list';
          master: FuzzStationId;
          op: 'add' | 'remove' | 'move';
      }
    | { kind: 'feature-prefix'; master: FuzzStationId; value: number }
    | { kind: 'feature-class'; master: FuzzStationId; members: string[] }
    | {
          kind: 'station-metric';
          master: FuzzStationId;
          key: string;
          value: number;
      }
    | {
          kind: 'instance';
          master: FuzzStationId;
          op: 'add' | 'edit' | 'remove';
          id: string;
          wght: number;
      }
    | {
          kind: 'font-info';
          master: FuzzStationId;
          field: 'designer' | 'version' | 'vendor';
          value: number;
      };

const EXTENDED_KINDS = new Set<string>([
    'node-insert',
    'node-remove',
    'smooth',
    'segment-curve',
    'contour-add',
    'path-boolean',
    'contour-remove',
    'contour-reverse',
    'contour-open',
    'transform',
    'nudge',
    'component-add',
    'component-remove',
    'component-decompose',
    'component-swap',
    'component-transform',
    'shape-reorder',
    'guide',
    'anchor-add',
    'anchor-remove',
    'anchor-rename',
    'glyph-property',
    'metrics-key',
    'free-drawing',
    'background',
    'variation',
    'glyph-add',
    'glyph-delete',
    'glyph-rename',
    'kern-group-delete',
    'feature-list',
    'feature-prefix',
    'feature-class',
    'station-metric',
    'instance',
    'font-info'
]);

export function isExtendedFuzzEdit(edit: FuzzEdit): edit is ExtendedFuzzEdit {
    return EXTENDED_KINDS.has(edit.kind);
}

function describeExtendedFuzzEdit(edit: ExtendedFuzzEdit): string {
    const at =
        'glyph' in edit && edit.glyph
            ? `${edit.glyph}/${edit.master}`
            : `${edit.master}`;
    switch (edit.kind) {
        case 'node-insert':
        case 'node-remove':
        case 'smooth':
            return `${edit.kind} ${at} shape ${edit.shape} node ${edit.node}`;
        case 'segment-curve':
            return `segment-curve ${at} shape ${edit.shape} seg ${edit.segment} bow ${edit.bow}`;
        case 'contour-add':
            return `contour-add ${at} [${edit.rect.join(', ')}]`;
        case 'path-boolean':
            return `path-boolean ${at} ${edit.op}`;
        case 'contour-remove':
        case 'contour-reverse':
        case 'component-remove':
        case 'component-decompose':
            return `${edit.kind} ${at} shape ${edit.shape}`;
        case 'contour-open':
            return `${edit.closed ? 'close' : 'open'} contour ${at} shape ${edit.shape}`;
        case 'transform':
            return `transform ${at} ${edit.op}`;
        case 'nudge':
            return `nudge ${at} ${edit.target} ${edit.target === 'point' ? `${edit.shape}:` : ''}${edit.index} ${edit.shift ? 'shift+' : ''}${edit.key}`;
        case 'component-add':
            return `component-add ${at} ${edit.reference} at (${edit.x}, ${edit.y})`;
        case 'component-swap':
            return `component-swap ${at} shape ${edit.shape} to ${edit.reference}`;
        case 'component-transform':
            return `component-transform ${at} shape ${edit.shape} by (${edit.dx}, ${edit.dy}) scale ${edit.scale}${edit.rotation ? ` rot ${edit.rotation}` : ''}${edit.skew && (edit.skew[0] || edit.skew[1]) ? ` skew [${edit.skew.join(',')}]` : ''}`;
        case 'shape-reorder':
            return `shape-reorder ${at} shape ${edit.shape} ${edit.command}`;
        case 'guide':
            return `guide ${edit.scope} ${edit.op} ${at}${edit.op === 'remove' ? ` #${edit.index}` : ` ${edit.name} (${edit.x}, ${edit.y}, ${edit.angle}°)`}`;
        case 'anchor-add':
            return `anchor-add ${at} ${edit.name} at (${edit.x}, ${edit.y})`;
        case 'anchor-remove':
            return `anchor-remove ${at} ${edit.name}`;
        case 'anchor-rename':
            return `anchor-rename ${at} ${edit.name} to ${edit.to}`;
        case 'glyph-property':
            return `glyph-property ${edit.glyph} ${edit.property} = ${JSON.stringify(edit.value)}`;
        case 'metrics-key':
            return `metrics-key ${edit.scope === 'drawing' ? at : edit.glyph} ${edit.side} = ${JSON.stringify(edit.value)}`;
        case 'free-drawing':
            return `free-drawing ${edit.op} ${edit.glyph} at wght ${edit.wght}${edit.op === 'edit' ? ` by (${edit.dx}, ${edit.dy})` : ''}`;
        case 'background':
            return `background ${edit.op} ${at}${edit.op === 'edit' ? ` by (${edit.dx}, ${edit.dy})` : ''}`;
        case 'variation':
            return `variation ${edit.op} ${edit.glyph} wght ≥ ${edit.min}${edit.op === 'edit' ? ` by (${edit.dx}, ${edit.dy})` : ''}`;
        case 'glyph-add':
        case 'glyph-delete':
            return `${edit.kind} ${edit.name}`;
        case 'glyph-rename':
            return `glyph-rename ${edit.name} to ${edit.to}`;
        case 'kern-group-delete':
            return `delete ${edit.side} kerning group @${edit.group}`;
        case 'feature-list':
            return `feature-list ${edit.op} ${FUZZ_EXTRA_FEATURE[0]}`;
        case 'feature-prefix':
            return `languagesystems ${edit.value % 2 ? 'DFLT only' : 'DFLT and latn'}, mark ${edit.value}`;
        case 'feature-class':
            return `class @fuzz = [${edit.members.join(' ')}]`;
        case 'station-metric':
            return `station-metric ${edit.master} ${edit.key} = ${edit.value}`;
        case 'instance':
            return `instance ${edit.op} ${edit.id} at wght ${edit.wght}`;
        case 'font-info':
            return `font-info ${edit.field} = ${edit.value}`;
    }
}

export function describeFuzzEdit(edit: FuzzEdit): string {
    if (isExtendedFuzzEdit(edit)) {
        return describeExtendedFuzzEdit(edit);
    }
    switch (edit.kind) {
        case 'outline':
            return `outline ${edit.glyph}/${edit.master} shape ${edit.shape} node ${edit.node} by (${edit.dx}, ${edit.dy})`;
        case 'anchor':
            return `anchor ${edit.glyph}/${edit.master} ${edit.anchor} by (${edit.dx}, ${edit.dy})`;
        case 'width':
            return `width ${edit.glyph}/${edit.master} by ${edit.dw}`;
        case 'align':
            return `automatic alignment ${edit.automatic ? 'on' : 'off'} ${edit.glyph}/${edit.master}`;
        case 'kern':
            return `kern${edit.rtl ? ' rtl' : ''} ${edit.pair}/${edit.master} = ${edit.value}`;
        case 'kern-delete':
            return `delete kern${edit.rtl ? ' rtl' : ''} ${edit.pair}/${edit.master}`;
        case 'kern-group':
            return `${edit.include ? 'add' : 'remove'} ${edit.glyph} ${edit.include ? 'to' : 'from'} ${edit.side ?? 'first'} kerning group @${edit.group}`;
        case 'feature':
            return `feature ${FUZZ_FEATURE_TAG} code, mark ${edit.value}`;
        case 'unicode':
            return `${edit.add ? 'add' : 'remove'} U+${FUZZ_EXTRA_CODEPOINT.toString(16).toUpperCase()} ${edit.add ? 'to' : 'from'} ${edit.glyph}`;
        default:
            return `${edit.kind} ${edit.historyTargetKey ? `${edit.historyTargetKey} ` : ''}${edit.glyph}/${edit.master}`;
    }
}

/**
 * Apply one edit in this window through the path the editor itself uses:
 * model transactions for point, width, component and kerning edits, the
 * canvas anchor-drag commit (with automatic recomposition) for anchors, and
 * the Undo command for undo and redo. Resolves once the edit is committed.
 */
export type FuzzEditHistoryMeta = {
    historyGlyph: string | null;
    fontWide: boolean;
    glyphWide: boolean;
    postCommitHash?: string | null;
    appDurationMs?: number;
    syncDurationMs?: number;
};

export async function applyFuzzEdit(
    page: Page,
    edit: FuzzEdit,
    options: {
        awaitCloud?: boolean;
        skipOpen?: boolean;
        readPostCommitHash?: boolean;
        awaitPaint?: boolean;
    } = {}
): Promise<FuzzEditHistoryMeta> {
    try {
        return await applyFuzzEditUnguarded(page, edit, options);
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (!message.includes('read-only')) {
            throw error;
        }
        // Why the window refused: its own session, or what main relayed.
        const why = await page
            .evaluate(() => {
                const w = window as any;
                const plugin = w.cloudPlugin;
                const relayed = plugin?.relayedCloudState;
                return JSON.stringify({
                    linked: w.windowRole?.isLinkedWindow?.() === true,
                    relayedCanMutate:
                        relayed?.kind === 'active' ? relayed.canMutate : null,
                    relayedStatus:
                        relayed?.kind === 'active'
                            ? (relayed.status ?? null)
                            : null,
                    linkedReadOnly: w.windowSync?.linkedReadOnly ?? null,
                    mainMissing: w.windowSync?.mainMissingLatched ?? null,
                    sessionAllows: plugin?._sessionAllowsMutation?.() ?? null,
                    connectionStatus: plugin?.connectionStatus ?? null,
                    walHealth: plugin?._liveSession?.walHealth ?? null,
                    offlineLevel: plugin?._offlineEditLimit?.level ?? null,
                    role: plugin?.getCurrentAssetRole?.() ?? null,
                    canMutateNow: plugin?.canMutateCurrentAsset?.() ?? null,
                    outlineActive:
                        w.glyphCanvas?.outlineEditor?.active === true,
                    outlineGlyph:
                        w.glyphCanvas?.outlineEditor?.currentGlyphName ?? null,
                    currentGlyph:
                        w.glyphCanvas?.getCurrentGlyphName?.() ?? null,
                    sparseWorking:
                        w.patchSyncEngine?.hasSparseWorkingSet?.() === true,
                    writeBlockers:
                        w.patchSyncEngine?.listSparseWriteBlockers?.([
                            w.glyphCanvas?.outlineEditor?.currentGlyphName ??
                                w.glyphCanvas?.getCurrentGlyphName?.() ??
                                ''
                        ]) ?? null
                });
            })
            .catch(() => 'unknown');
        throw new Error(`${message}\nread-only state: ${why}`);
    }
}

async function applyFuzzEditUnguarded(
    page: Page,
    edit: FuzzEdit,
    options: {
        awaitCloud?: boolean;
        skipOpen?: boolean;
        readPostCommitHash?: boolean;
        awaitPaint?: boolean;
    } = {}
): Promise<FuzzEditHistoryMeta> {
    if (options.skipOpen !== true) {
        await openFuzzGlyph(page, fuzzEditOpenGlyph(edit), edit.master);
    }
    if (isExtendedFuzzEdit(edit)) {
        return applyExtendedFuzzEdit(
            page,
            edit,
            options.awaitCloud !== false,
            options.readPostCommitHash === true,
            options.awaitPaint === true
        );
    }
    return page.evaluate(
        async (step) => {
            const w = window as any;
            const bridge = w.patchSyncEngine;
            const font = w.currentFontModel;
            const appOpStart = performance.now();
            const preCompileVersion = Number(
                w.fontManager?.currentFont?.compileRequestVersion ?? 0
            );
            let latestCompiledRev = -1;
            let compiledWaiter: ((rev: number) => void) | null = null;
            const onPaintCompiled = (event: Event) => {
                const detail = (event as CustomEvent).detail ?? {};
                const rev = Number(detail.fontRevisionKey);
                if (Number.isFinite(rev) && rev > latestCompiledRev) {
                    latestCompiledRev = rev;
                    compiledWaiter?.(rev);
                }
            };
            if (step.awaitPaint) {
                window.addEventListener('editingFontCompiled', onPaintCompiled);
            }
            let undoRedoApplied = step.kind !== 'undo' && step.kind !== 'redo';
            let actionStart: number | undefined;
            let syncDurationMs: number | undefined;
            const origSyncDrawings = bridge?.syncDrawingsFromJson;
            const hadOwnSyncDrawings = Boolean(
                bridge &&
                Object.prototype.hasOwnProperty.call(
                    bridge,
                    'syncDrawingsFromJson'
                )
            );
            if (typeof origSyncDrawings === 'function') {
                bridge.syncDrawingsFromJson = function (
                    this: any,
                    ...args: any[]
                ) {
                    const t0 = performance.now();
                    if (actionStart === undefined) actionStart = t0;
                    try {
                        return origSyncDrawings.apply(this, args);
                    } finally {
                        syncDurationMs = performance.now() - t0;
                    }
                };
            }
            const transact = (
                label: string,
                source: string,
                editType: string | null,
                mutate: () => void
            ) => {
                bridge.beginTransaction(label, null, {
                    compileChangeSource: source,
                    compileEditType: editType
                });
                try {
                    mutate();
                } finally {
                    const t0 = performance.now();
                    if (actionStart === undefined) actionStart = t0;
                    try {
                        bridge.endTransaction();
                    } finally {
                        syncDurationMs = performance.now() - t0;
                    }
                }
            };
            const restoreSyncDrawings = () => {
                if (typeof origSyncDrawings === 'function') {
                    if (hadOwnSyncDrawings) {
                        bridge.syncDrawingsFromJson = origSyncDrawings;
                    } else {
                        delete bridge.syncDrawingsFromJson;
                    }
                }
            };
            const awaitNextFrame = () =>
                new Promise<void>((resolve) => {
                    if (typeof requestAnimationFrame === 'function') {
                        requestAnimationFrame(() => resolve());
                    } else {
                        setTimeout(resolve, 0);
                    }
                });
            try {
                if (step.kind === 'undo' || step.kind === 'redo') {
                    const compiled: string[] = [];
                    const onCompiled = (event: Event) => {
                        const detail = (event as CustomEvent).detail ?? {};
                        compiled.push(
                            `${detail.fontRevisionKey}${detail.error ? ` error ${String(detail.error).slice(0, 120)}` : ''}`
                        );
                    };
                    window.addEventListener('editingFontCompiled', onCompiled);
                    const methodName = step.kind;
                    const origMethod = bridge?.[methodName];
                    const hadOwn = Boolean(
                        bridge &&
                        Object.prototype.hasOwnProperty.call(bridge, methodName)
                    );
                    if (typeof origMethod === 'function') {
                        bridge[methodName] = function (
                            this: any,
                            ...args: any[]
                        ) {
                            const t0 = performance.now();
                            if (actionStart === undefined) actionStart = t0;
                            try {
                                const result = origMethod.apply(this, args);
                                if (result) undoRedoApplied = true;
                                return result;
                            } finally {
                                syncDurationMs = performance.now() - t0;
                            }
                        };
                    }
                    try {
                        await w.runBridgeUndoRedo(
                            step.kind,
                            step.glyph,
                            step.glyph,
                            step.master,
                            step.historyTargetKey ?? null
                        );
                    } catch (error) {
                        await new Promise((resolve) =>
                            setTimeout(resolve, 15000)
                        );
                        throw new Error(
                            `${error instanceof Error ? error.message : String(error)}; requested ${w.fontManager?.currentFont?.compileRequestVersion}; compiles seen: ${compiled.join(', ') || 'none'}; worker mirror ${w.fontManager?.workerMirrorState?.kind ?? 'unknown'}, compile in flight ${!!w.fontManager?.editingCompileInFlight}`
                        );
                    } finally {
                        if (typeof origMethod === 'function') {
                            if (hadOwn) {
                                bridge[methodName] = origMethod;
                            } else {
                                delete bridge[methodName];
                            }
                        }
                        window.removeEventListener(
                            'editingFontCompiled',
                            onCompiled
                        );
                    }
                } else if (step.kind === 'kern-delete') {
                    const station = font.stations.find(
                        (item: any) => item.id === step.master
                    );
                    transact(
                        'Delete kerning pair',
                        'keyboard-kerning-value',
                        'kerning-value',
                        () => {
                            if (step.rtl) {
                                const next = { ...station.kerning_rtl };
                                delete next[step.pair];
                                station.kerning_rtl = next;
                            } else {
                                const next = { ...station.kerning };
                                delete next[step.pair];
                                station.kerning = next;
                            }
                        }
                    );
                } else if (step.kind === 'kern-group') {
                    // The overview's kerning-group membership commit.
                    transact(
                        step.include
                            ? 'Add kern group membership'
                            : 'Remove kern group membership',
                        'keyboard-kerning-groups',
                        'kerning-groups',
                        () => {
                            const property =
                                step.side === 'second'
                                    ? 'second_kern_groups'
                                    : 'first_kern_groups';
                            const groups: Record<string, string[]> = {};
                            for (const [name, members] of Object.entries(
                                font[property] ?? {}
                            )) {
                                const list = members as string[];
                                groups[name] = step.include
                                    ? list.filter(
                                          (member) => member !== step.glyph
                                      )
                                    : [...list];
                            }
                            const members = (groups[step.group] ?? []).filter(
                                (name) => name !== step.glyph
                            );
                            groups[step.group] = step.include
                                ? [...members, step.glyph]
                                : members;
                            font[property] = groups;
                        }
                    );
                } else if (step.kind === 'feature') {
                    // Font Info's feature-code commit: a synthetic change set on
                    // the feature's history target.
                    const features = font.features.features;
                    const index = features.findIndex(
                        (entry: any) => entry[0] === step.tag
                    );
                    const codeData = features[index][1];
                    const previous = codeData.code || '';
                    const next = `${step.base}\n# fuzz mark ${step.value}`;
                    const options = {
                        compileChangeSource: 'feature-code',
                        compileEditType: 'feature'
                    };
                    bridge.beginTransaction(
                        'Edit feature code',
                        {
                            type: 'feature',
                            key: `feature:${step.tag}:1`,
                            label: step.tag
                        },
                        options
                    );
                    try {
                        codeData.code = next;
                        bridge.applySyntheticChangeSet(
                            'Edit feature code',
                            [
                                {
                                    op: 'set',
                                    path: [
                                        'features',
                                        'features',
                                        index,
                                        1,
                                        'code'
                                    ],
                                    oldValue: previous,
                                    newValue: next
                                }
                            ],
                            options
                        );
                    } finally {
                        bridge.endTransaction();
                    }
                } else if (step.kind === 'unicode') {
                    // The overview's Unicode field commit.
                    const glyph = font.findGlyph(step.glyph);
                    const current: number[] = [...(glyph.codepoints ?? [])];
                    const rest = current.filter(
                        (value) => value !== step.extraCodepoint
                    );
                    transact('Set glyph Unicode', 'font-info', null, () => {
                        const next = step.add
                            ? [...rest, step.extraCodepoint]
                            : rest;
                        glyph.codepoints = next.length ? next : undefined;
                    });
                } else if (step.kind === 'kern') {
                    const station = font.stations.find(
                        (item: any) => item.id === step.master
                    );
                    transact(
                        'Edit kerning pair',
                        'keyboard-kerning-value',
                        'kerning-value',
                        () => {
                            if (step.rtl) {
                                station.kerning_rtl = {
                                    ...station.kerning_rtl,
                                    [step.pair]: step.value
                                };
                            } else {
                                station.kerning = {
                                    ...station.kerning,
                                    [step.pair]: step.value
                                };
                            }
                        }
                    );
                } else {
                    const drawing = font
                        .findGlyph(step.glyph)
                        .findDrawingById(step.master);
                    if (step.kind === 'outline') {
                        const node = drawing.paths[step.shape].nodes[step.node];
                        transact('Move point', 'keyboard-outline', null, () => {
                            node.x = node.x + step.dx;
                            node.y = node.y + step.dy;
                        });
                    } else if (step.kind === 'width') {
                        transact(
                            'Set width',
                            'keyboard-sidebearing',
                            null,
                            () => {
                                drawing.width = drawing.width + step.dw;
                            }
                        );
                    } else if (step.kind === 'align') {
                        transact(
                            'Automatic alignment',
                            'component-property',
                            null,
                            () => {
                                for (const shape of drawing.shapes) {
                                    const component = shape.asComponent?.();
                                    if (component) {
                                        component.automaticAlignment =
                                            step.automatic;
                                    }
                                }
                                if (step.automatic) {
                                    drawing.rebuildAutomaticComposition();
                                }
                            }
                        );
                    } else if (step.kind === 'anchor') {
                        // The canvas anchor drag: move, recompose the automatic
                        // composites built on it, then sync the changed layers.
                        const anchor = drawing.anchors.find(
                            (item: any) => item.name === step.anchor
                        );
                        const affected = new Set<string>([step.glyph]);
                        w.changeBridge.runWithoutRecording(() => {
                            anchor.x = anchor.x + step.dx;
                            anchor.y = anchor.y + step.dy;
                            for (const name of font.rebuildAutomaticCompositesForGlyphs(
                                new Set([step.glyph]),
                                {
                                    preferredDrawingId: step.master,
                                    preferredSourceGlyphName: step.glyph
                                }
                            )) {
                                affected.add(name);
                            }
                        });
                        w.fontManager.currentFont.syncJsonFromModel();
                        const targets = [...affected].map((glyphName) => ({
                            glyphName,
                            layerId: step.master
                        }));
                        w.changeBridge.syncDrawingsFromJson(
                            targets,
                            'Drag anchor',
                            undefined,
                            undefined,
                            undefined,
                            targets,
                            'mouse-drag-anchor',
                            'mouse-drag-anchor',
                            null
                        );
                    }
                }
                if (step.awaitPaint) {
                    if (undoRedoApplied) {
                        await w.getCommittedChangeRefreshPromise?.();
                        const targetRev = Number(
                            w.fontManager?.currentFont?.compileRequestVersion ??
                                0
                        );
                        if (
                            targetRev > preCompileVersion &&
                            latestCompiledRev < targetRev
                        ) {
                            await new Promise<void>((resolve) => {
                                const timer = setTimeout(resolve, 15000);
                                compiledWaiter = (rev) => {
                                    if (rev >= targetRev) {
                                        clearTimeout(timer);
                                        compiledWaiter = null;
                                        resolve();
                                    }
                                };
                            });
                        }
                    }
                    await awaitNextFrame();
                }
                const appDurationMs =
                    actionStart !== undefined
                        ? performance.now() - actionStart
                        : performance.now() - appOpStart;
                if (step.awaitCloud) {
                    await bridge.waitForPendingCloudCommits?.();
                }
                const postCommitHash = step.readPostCommitHash
                    ? ((await w.__fuzzConvergeDigestCache
                          ?.readHash?.()
                          ?.catch(() => null)) ?? null)
                    : null;
                if (step.kind === 'undo' || step.kind === 'redo') {
                    return {
                        historyGlyph: null,
                        fontWide: false,
                        glyphWide: false,
                        postCommitHash,
                        appDurationMs,
                        syncDurationMs
                    };
                }
                const log: any[] = bridge?._changeLog ?? [];
                const isUserHistoryEntry = (entry: any) =>
                    entry.historyAction === 'change' &&
                    entry.transactionLabel !== 'Glyph revision' &&
                    entry.transactionLabel !== 'Update cloud catalog' &&
                    entry.path !== 'fontDeps' &&
                    !String(entry.path || '').startsWith('glyphRevisions.') &&
                    !String(entry.path || '').startsWith('glyphCatalog.');
                const own = log.filter(isUserHistoryEntry);
                const last = own.at(-1);
                if (!last) {
                    return {
                        historyGlyph: null,
                        fontWide: false,
                        glyphWide: false,
                        postCommitHash,
                        appDurationMs,
                        syncDurationMs
                    };
                }
                const lastEntries = own.filter(
                    (entry) => entry.historyItemId === last.historyItemId
                );
                const hasNonGlyphPath = lastEntries.some(
                    (entry) => !String(entry.path || '').startsWith('glyphs.')
                );
                const glyphWide = lastEntries.some(
                    (entry) => entry.undoScope === 'glyph'
                );
                return {
                    historyGlyph: null,
                    fontWide: hasNonGlyphPath,
                    glyphWide,
                    postCommitHash,
                    appDurationMs,
                    syncDurationMs
                };
            } finally {
                restoreSyncDrawings();
                window.removeEventListener(
                    'editingFontCompiled',
                    onPaintCompiled
                );
            }
        },
        {
            ...edit,
            awaitCloud: options.awaitCloud !== false,
            readPostCommitHash: options.readPostCommitHash === true,
            awaitPaint: options.awaitPaint === true,
            tag: FUZZ_FEATURE_TAG,
            base: FUZZ_FEATURE_CODE,
            extraCodepoint: FUZZ_EXTRA_CODEPOINT
        }
    );
}

/**
 * Apply an extended edit in this window: a model transaction, as the editor
 * commits it, except glyph add, rename and delete (which record their own
 * transaction) and the keyboard nudge (the outline editor's own key path).
 */
async function applyExtendedFuzzEdit(
    page: Page,
    edit: ExtendedFuzzEdit,
    awaitCloud: boolean,
    readPostCommitHash = false,
    awaitPaint = false
): Promise<FuzzEditHistoryMeta> {
    return page.evaluate(
        async ({
            step,
            awaitCloud: wait,
            readPostCommitHash: wantPostHash,
            awaitPaint: wantPaint,
            stationIds,
            extra,
            systems,
            dfltOnly
        }) => {
            const w = window as any;
            const bridge = w.patchSyncEngine;
            const font = w.currentFontModel;
            const appOpStart = performance.now();
            const preCompileVersion = Number(
                w.fontManager?.currentFont?.compileRequestVersion ?? 0
            );
            let latestCompiledRev = -1;
            let compiledWaiter: ((rev: number) => void) | null = null;
            const onPaintCompiled = (event: Event) => {
                const detail = (event as CustomEvent).detail ?? {};
                const rev = Number(detail.fontRevisionKey);
                if (Number.isFinite(rev) && rev > latestCompiledRev) {
                    latestCompiledRev = rev;
                    compiledWaiter?.(rev);
                }
            };
            if (wantPaint) {
                window.addEventListener('editingFontCompiled', onPaintCompiled);
            }
            let actionStart: number | undefined;
            let syncDurationMs: number | undefined;
            const origEndTx = bridge?.endTransaction;
            const hadOwnEndTx = Boolean(
                bridge &&
                Object.prototype.hasOwnProperty.call(bridge, 'endTransaction')
            );
            if (typeof origEndTx === 'function') {
                bridge.endTransaction = function (this: any, ...args: any[]) {
                    const t0 = performance.now();
                    if (actionStart === undefined) actionStart = t0;
                    try {
                        return origEndTx.apply(this, args);
                    } finally {
                        syncDurationMs = performance.now() - t0;
                    }
                };
            }
            const restoreEndTx = () => {
                if (typeof origEndTx === 'function') {
                    if (hadOwnEndTx) {
                        bridge.endTransaction = origEndTx;
                    } else {
                        delete bridge.endTransaction;
                    }
                }
            };
            const plain = (value: unknown) =>
                value === undefined
                    ? undefined
                    : JSON.parse(JSON.stringify(value));
            const transact = (
                label: string,
                source: string,
                editType: string | null,
                mutate: () => void
            ) => {
                bridge.beginTransaction(label, null, {
                    compileChangeSource: source,
                    compileEditType: editType
                });
                try {
                    mutate();
                } finally {
                    bridge.endTransaction();
                }
            };
            try {
                const glyphName =
                    'glyph' in step && step.glyph ? step.glyph : '';
                const glyph = glyphName ? font.findGlyph(glyphName) : null;
                const atStation = (id: string) => {
                    const drawing = glyph.findDrawingById(id);
                    if (!drawing) {
                        throw new Error(`${glyphName} has no drawing ${id}`);
                    }
                    return drawing;
                };
                const rawLayers = (): any[] =>
                    (glyph.toJSON?.() ?? glyph.data)?.layers ?? [];
                // Every drawing that interpolates with the others: station,
                // free and variation drawings, not backgrounds.
                const compatible = () => {
                    // Not by background links: a background links back to its
                    // foreground too.
                    return rawLayers()
                        .filter((layer) => layer.is_background !== true)
                        .map((layer) => {
                            const drawing =
                                glyph.findDrawingById(layer.id) ??
                                (glyph.featureVariations ?? [])
                                    .map((variation: any) =>
                                        variation.findDrawingById?.(layer.id)
                                    )
                                    .find(Boolean);
                            if (!drawing) {
                                throw new Error(
                                    `${glyphName} drawing ${layer.id} is not reachable`
                                );
                            }
                            return drawing;
                        });
                };
                const pathAt = (drawing: any, index: number) => {
                    const path = drawing.shapes[index]?.asPath?.();
                    if (!path || drawing.shapes[index]?.isComponent?.()) {
                        throw new Error(
                            `${glyphName} shape ${index} is not a contour`
                        );
                    }
                    return path;
                };
                const componentAt = (drawing: any, index: number) => {
                    const shape = drawing.shapes[index];
                    if (!shape?.isComponent?.()) {
                        throw new Error(
                            `${glyphName} shape ${index} is not a component`
                        );
                    }
                    return shape.asComponent();
                };
                const appendRect = (path: any, [x0, y0, x1, y1]: number[]) => {
                    path.appendNode(x0, y0, 'Line');
                    path.appendNode(x1, y0, 'Line');
                    path.appendNode(x1, y1, 'Line');
                    path.appendNode(x0, y1, 'Line');
                };
                // Copy shapes and anchors into a new drawing, each point mixed
                // from two drawings (t = 0 copies `from`) and moved by dy.
                const copyMixed = (
                    target: any,
                    from: any,
                    to: any,
                    t: number,
                    dy = 0
                ) => {
                    const mix = (a: number, b: number) =>
                        Math.round(a + (b - a) * t);
                    from.shapes.forEach((shape: any, index: number) => {
                        const other = to.shapes[index];
                        if (shape.isComponent?.()) {
                            const a = shape.asComponent();
                            const b = other.asComponent();
                            const [ax, ay] = a.transform?.translation ?? [0, 0];
                            const [bx, by] = b.transform?.translation ?? [0, 0];
                            target.addComponent(a.reference, {
                                translation: [mix(ax, bx), mix(ay, by) + dy],
                                scale: [1, 1],
                                rotation: 0,
                                skew: [0, 0]
                            });
                            return;
                        }
                        const a = shape.asPath();
                        const b = other.asPath();
                        const path = target.addPath(a.closed !== false);
                        a.nodes.forEach((node: any, nodeIndex: number) => {
                            const peer = b.nodes[nodeIndex];
                            path.appendNode(
                                mix(node.x, peer.x),
                                mix(node.y, peer.y) + dy,
                                node.nodetype,
                                node.smooth
                            );
                        });
                    });
                    (from.anchors ?? []).forEach(
                        (anchor: any, index: number) => {
                            const peer = to.anchors[index];
                            target.addAnchor(
                                mix(anchor.x, peer.x),
                                mix(anchor.y, peer.y) + dy,
                                anchor.name
                            );
                        }
                    );
                };
                const moveFirstNode = (
                    drawing: any,
                    dx: number,
                    dy: number
                ) => {
                    const node = drawing.paths?.[0]?.nodes?.[0];
                    if (!node) {
                        throw new Error(
                            `${glyphName} drawing ${drawing.id} has no point`
                        );
                    }
                    node.x = node.x + dx;
                    node.y = node.y + dy;
                };
                const outline = (label: string, mutate: () => void) =>
                    transact(label, 'keyboard-outline', null, mutate);
                const fontInfo = (label: string, mutate: () => void) =>
                    transact(label, 'font-info', null, mutate);

                switch (step.kind) {
                    case 'node-insert':
                        outline('Insert point', () => {
                            for (const drawing of compatible()) {
                                const path = pathAt(drawing, step.shape);
                                const count = path.nodes.length;
                                const before =
                                    path.nodes[(step.node - 1 + count) % count];
                                const after = path.nodes[step.node];
                                path.insertNode(
                                    step.node,
                                    Math.round((before.x + after.x) / 2),
                                    Math.round((before.y + after.y) / 2),
                                    'Line'
                                );
                            }
                        });
                        break;
                    case 'node-remove':
                        outline('Delete point', () => {
                            for (const drawing of compatible()) {
                                pathAt(drawing, step.shape).removeNode(
                                    step.node
                                );
                            }
                        });
                        break;
                    case 'smooth':
                        // Smoothness is part of a point's type when drawings
                        // interpolate, so it changes in every drawing alike.
                        outline('Toggle smooth', () => {
                            const smooth = !pathAt(
                                atStation(step.master),
                                step.shape
                            ).nodes[step.node].smooth;
                            for (const drawing of compatible()) {
                                pathAt(drawing, step.shape).nodes[
                                    step.node
                                ].smooth = smooth;
                            }
                        });
                        break;
                    case 'segment-curve':
                        outline('Convert segment to curve', () => {
                            for (const drawing of compatible()) {
                                const path = pathAt(drawing, step.shape);
                                if (
                                    !path._convertLineSegmentToCurve(
                                        step.segment
                                    )
                                ) {
                                    continue;
                                }
                                const nodes = path.nodes;
                                const total = nodes.length;
                                // Round inserted handle coordinates to grid, and
                                // bow the converted segment's two OffCurve handles
                                // in Y so X-extrema remain unchanged while the
                                // compiled curve visibly differs from a line.
                                for (const node of nodes) {
                                    node.x = Math.round(node.x);
                                    node.y = Math.round(node.y);
                                }
                                const firstOnCurve = nodes.findIndex(
                                    (n: any) => n.nodetype !== 'OffCurve'
                                );
                                if (firstOnCurve >= 0) {
                                    const segCount = path.closed
                                        ? total
                                        : total - 1;
                                    let segIdx = 0;
                                    let offs: any[] = [];
                                    for (
                                        let stepIdx = 1;
                                        stepIdx <= segCount;
                                        stepIdx += 1
                                    ) {
                                        const idx =
                                            (firstOnCurve + stepIdx) % total;
                                        const node = nodes[idx];
                                        if (node.nodetype === 'OffCurve') {
                                            offs.push(node);
                                            continue;
                                        }
                                        if (
                                            segIdx === step.segment &&
                                            offs.length === 2
                                        ) {
                                            offs[0].y = Math.round(
                                                offs[0].y + step.bow
                                            );
                                            offs[1].y = Math.round(
                                                offs[1].y + step.bow
                                            );
                                            break;
                                        }
                                        segIdx += 1;
                                        offs = [];
                                    }
                                }
                            }
                        });
                        break;
                    case 'contour-add':
                        outline('Add contour', () => {
                            for (const drawing of compatible()) {
                                const newPath = drawing.addPath(true);
                                if (step.quadratic) {
                                    const [x0, y0, x1, y1] = step.rect;
                                    const mx = Math.round((x0 + x1) / 2);
                                    const my = Math.round((y0 + y1) / 2);
                                    newPath.appendNode(x0, my, 'QCurve', false);
                                    newPath.appendNode(
                                        x0,
                                        y0,
                                        'OffCurve',
                                        false
                                    );
                                    newPath.appendNode(mx, y0, 'QCurve', false);
                                    newPath.appendNode(
                                        x1,
                                        y0,
                                        'OffCurve',
                                        false
                                    );
                                    newPath.appendNode(x1, my, 'QCurve', false);
                                    newPath.appendNode(
                                        x1,
                                        y1,
                                        'OffCurve',
                                        false
                                    );
                                    newPath.appendNode(mx, y1, 'QCurve', false);
                                    newPath.appendNode(
                                        x0,
                                        y1,
                                        'OffCurve',
                                        false
                                    );
                                } else {
                                    appendRect(newPath, step.rect);
                                }
                            }
                        });
                        break;
                    case 'path-boolean': {
                        const drawings = compatible();
                        const rectToJson = ([x0, y0, x1, y1]: [
                            number,
                            number,
                            number,
                            number
                        ]) => ({
                            closed: true,
                            nodes: [
                                { x: x0, y: y0, nodetype: 'Line' },
                                { x: x1, y: y0, nodetype: 'Line' },
                                { x: x1, y: y1, nodetype: 'Line' },
                                { x: x0, y: y1, nodetype: 'Line' }
                            ]
                        });
                        const pathSet = [
                            rectToJson(step.rects[0]),
                            rectToJson(step.rects[1])
                        ];
                        const results =
                            await w.fontCompilation.requestBooleanOpPaths(
                                step.op,
                                drawings.map(() => pathSet)
                            );
                        outline(`Path boolean ${step.op}`, () => {
                            drawings.forEach((drawing: any, idx: number) => {
                                for (const produced of results[idx] ?? []) {
                                    const newPath = drawing.addPath(
                                        produced.closed !== false
                                    );
                                    for (const node of produced.nodes ?? []) {
                                        newPath.appendNode(
                                            node.x,
                                            node.y,
                                            node.nodetype,
                                            false
                                        );
                                    }
                                }
                            });
                        });
                        break;
                    }
                    case 'contour-remove':
                        outline('Delete contour', () => {
                            for (const drawing of compatible()) {
                                pathAt(drawing, step.shape);
                                drawing.removeShape(step.shape);
                            }
                        });
                        break;
                    case 'contour-reverse':
                        outline('Reverse contour direction', () => {
                            for (const drawing of compatible()) {
                                pathAt(drawing, step.shape)._reverseDirection();
                            }
                        });
                        break;
                    case 'contour-open':
                        outline(
                            step.closed ? 'Close contour' : 'Open contour',
                            () => {
                                for (const drawing of compatible()) {
                                    pathAt(drawing, step.shape).closed =
                                        step.closed;
                                }
                            }
                        );
                        break;
                    case 'transform': {
                        const drawing = atStation(step.master);
                        const points = drawing.paths.flatMap(
                            (path: any) => path.nodes
                        );
                        const xs = points.map((node: any) => node.x);
                        const ys = points.map((node: any) => node.y);
                        const cx = (Math.min(...xs) + Math.max(...xs)) / 2;
                        const cy = (Math.min(...ys) + Math.max(...ys)) / 2;
                        const angle = (10 * Math.PI) / 180;
                        const map = (
                            x: number,
                            y: number
                        ): [number, number] => {
                            if (step.op === 'scale') {
                                return [
                                    cx + (x - cx) * 1.1,
                                    cy + (y - cy) * 1.1
                                ];
                            }
                            if (step.op === 'rotate') {
                                return [
                                    cx +
                                        (x - cx) * Math.cos(angle) -
                                        (y - cy) * Math.sin(angle),
                                    cy +
                                        (x - cx) * Math.sin(angle) +
                                        (y - cy) * Math.cos(angle)
                                ];
                            }
                            return [2 * cx - x, y];
                        };
                        outline('Transform', () => {
                            for (const item of [
                                ...points,
                                ...(drawing.anchors ?? [])
                            ]) {
                                const [x, y] = map(item.x, item.y);
                                item.x = Math.round(x);
                                item.y = Math.round(y);
                            }
                        });
                        break;
                    }
                    case 'nudge': {
                        const editor = w.glyphCanvas.outlineEditor;
                        const before = JSON.stringify(
                            atStation(step.master).toJSON()
                        );
                        // Read the drawing the model holds now, not one captured
                        // before the key: the commit may rebuild the glyph, and a
                        // detached object that moved must not count as a move.
                        const current = () =>
                            JSON.stringify(
                                w.currentFontModel
                                    ?.findGlyph?.(step.glyph)
                                    ?.findDrawingById?.(step.master)
                                    ?.toJSON?.() ?? null
                            );
                        editor.selectedPoints =
                            step.target === 'point'
                                ? [
                                      {
                                          contourIndex: step.shape,
                                          nodeIndex: step.index
                                      }
                                  ]
                                : [];
                        editor.selectedAnchors =
                            step.target === 'anchor' ? [step.index] : [];
                        editor.selectedComponents =
                            step.target === 'component' ? [step.shape] : [];
                        const canvas = w.glyphCanvas.canvas;
                        const init = {
                            key: step.key,
                            code: step.key,
                            shiftKey: step.shift,
                            bubbles: true,
                            cancelable: true
                        };
                        canvas.dispatchEvent(
                            new KeyboardEvent('keydown', init)
                        );
                        canvas.dispatchEvent(new KeyboardEvent('keyup', init));
                        const deadline = Date.now() + 5000;
                        const nudgeBackoff = [5, 10, 20, 50];
                        let nudgeAttempt = 0;
                        while (current() === before && Date.now() < deadline) {
                            const delay =
                                nudgeBackoff[
                                    Math.min(
                                        nudgeAttempt,
                                        nudgeBackoff.length - 1
                                    )
                                ];
                            nudgeAttempt += 1;
                            await new Promise((resolve) =>
                                setTimeout(resolve, delay)
                            );
                        }
                        await editor.flushPendingKeyboardPreviewCommit?.();
                        editor.selectedPoints = [];
                        editor.selectedAnchors = [];
                        editor.selectedComponents = [];
                        const after = current();
                        if (after === 'null') {
                            throw new Error(
                                `${step.glyph} has no drawing ${step.master} after the ${step.key} key`
                            );
                        }
                        if (after === before) {
                            throw new Error(
                                `the ${step.key} key moved nothing`
                            );
                        }
                        break;
                    }
                    case 'component-add':
                        transact(
                            'Add component',
                            'component-property',
                            null,
                            () => {
                                for (const drawing of compatible()) {
                                    drawing.addComponent(step.reference, {
                                        translation: [step.x, step.y],
                                        scale: [1, 1],
                                        rotation: 0,
                                        skew: [0, 0]
                                    });
                                }
                            }
                        );
                        break;
                    case 'component-remove':
                        transact(
                            'Remove component',
                            'component-property',
                            null,
                            () => {
                                for (const drawing of compatible()) {
                                    componentAt(drawing, step.shape);
                                    drawing.removeShape(step.shape);
                                }
                            }
                        );
                        break;
                    case 'component-swap':
                        transact(
                            'Change component',
                            'component-property',
                            null,
                            () => {
                                for (const drawing of compatible()) {
                                    componentAt(drawing, step.shape).reference =
                                        step.reference;
                                }
                            }
                        );
                        break;
                    case 'component-decompose':
                        transact(
                            'Decompose component',
                            'component-property',
                            null,
                            () => {
                                for (const drawing of compatible()) {
                                    componentAt(
                                        drawing,
                                        step.shape
                                    ).decompose();
                                }
                            }
                        );
                        break;
                    case 'component-transform':
                        transact(
                            'Transform component',
                            'component-property',
                            null,
                            () => {
                                const drawing = atStation(step.master);
                                const component = componentAt(
                                    drawing,
                                    step.shape
                                );
                                const transform =
                                    plain(component.transform) ?? {};
                                const [x, y] = transform.translation ?? [0, 0];
                                component.transform = {
                                    ...transform,
                                    translation: component.automaticAlignment
                                        ? [x, y]
                                        : [x + step.dx, y + step.dy],
                                    scale: [
                                        step.scale,
                                        step.scaleY ?? step.scale
                                    ],
                                    ...(step.rotation !== undefined
                                        ? { rotation: step.rotation }
                                        : {}),
                                    ...(step.skew !== undefined
                                        ? { skew: [...step.skew] }
                                        : {})
                                };
                                // As the editor does: an automatically aligned
                                // composite keeps the scale and is placed again.
                                drawing.invalidateContentCaches?.();
                                drawing.invalidateLayoutCache?.();
                                drawing.rebuildAutomaticComposition?.();
                            }
                        );
                        break;
                    case 'shape-reorder':
                        outline('Reorder shapes', () => {
                            atStation(step.master).moveShapes(
                                [step.shape],
                                step.command
                            );
                            for (const variation of glyph.featureVariations ??
                                []) {
                                const first = variation.drawings?.[0];
                                if (first) {
                                    first.moveShapes(
                                        [step.shape],
                                        step.command
                                    );
                                }
                            }
                        });
                        break;
                    case 'guide':
                        if (step.scope === 'drawing') {
                            outline('Edit guide', () => {
                                const drawing = atStation(step.master);
                                if (step.op === 'add') {
                                    drawing.addGuide(
                                        {
                                            x: step.x,
                                            y: step.y,
                                            angle: step.angle
                                        },
                                        step.name
                                    );
                                } else if (step.op === 'move') {
                                    const guide = drawing.guides[step.index];
                                    if (guide) {
                                        guide.pos = {
                                            x: step.x,
                                            y: step.y,
                                            angle: step.angle
                                        };
                                    }
                                } else {
                                    drawing.removeGuide(step.index);
                                }
                            });
                        } else {
                            fontInfo('Edit station guide', () => {
                                const station = font.stations.find(
                                    (item: any) => item.id === step.master
                                );
                                if (!station) {
                                    throw new Error(
                                        `Station ${step.master} not found`
                                    );
                                }
                                if (step.op === 'add') {
                                    station.addGuide(
                                        {
                                            x: step.x,
                                            y: step.y,
                                            angle: step.angle
                                        },
                                        step.name
                                    );
                                } else if (step.op === 'move') {
                                    const guide = station.guides[step.index];
                                    if (guide) {
                                        guide.pos = {
                                            x: step.x,
                                            y: step.y,
                                            angle: step.angle
                                        };
                                    }
                                } else {
                                    station.removeGuide(step.index);
                                }
                            });
                        }
                        break;
                    case 'anchor-add':
                        outline('Add anchor', () => {
                            for (const drawing of compatible()) {
                                drawing.addAnchor(step.x, step.y, step.name);
                            }
                        });
                        break;
                    case 'anchor-remove':
                        outline('Delete anchor', () => {
                            for (const drawing of compatible()) {
                                const index = (drawing.anchors ?? []).findIndex(
                                    (anchor: any) => anchor.name === step.name
                                );
                                if (index >= 0) {
                                    drawing.removeAnchor(index);
                                }
                            }
                        });
                        break;
                    case 'anchor-rename':
                        outline('Rename anchor', () => {
                            for (const drawing of compatible()) {
                                const anchor = (drawing.anchors ?? []).find(
                                    (item: any) => item.name === step.name
                                );
                                if (anchor) {
                                    anchor.name = step.to;
                                }
                            }
                        });
                        break;
                    case 'glyph-property':
                        fontInfo('Set glyph property', () => {
                            glyph[step.property] =
                                step.value === null ? undefined : step.value;
                        });
                        break;
                    case 'metrics-key':
                        transact(
                            'Set metrics key',
                            'keyboard-sidebearing',
                            null,
                            () => {
                                if (step.scope === 'drawing') {
                                    const drawing = atStation(step.master);
                                    drawing[`${step.side}MetricsKey`] =
                                        step.value ?? undefined;
                                    drawing.recomputeOwnMetricsKeys?.();
                                } else {
                                    glyph[`${step.side}MetricsKey`] =
                                        step.value ?? undefined;
                                    for (const drawing of glyph.drawings ??
                                        []) {
                                        drawing.recomputeOwnMetricsKeys?.();
                                    }
                                }
                            }
                        );
                        break;
                    case 'free-drawing':
                        if (step.op === 'add') {
                            outline('Add free drawing', () => {
                                const from = atStation(stationIds[0]);
                                const to = atStation(stationIds[1]);
                                const t = (step.wght - 100) / 800;
                                const drawing = glyph.addDrawing(
                                    Math.round(
                                        from.width + (to.width - from.width) * t
                                    ),
                                    { type: 'FreeFloating' }
                                );
                                drawing.location = { wght: step.wght };
                                copyMixed(drawing, from, to, t);
                            });
                        } else if (step.op === 'remove') {
                            outline('Remove free drawing', () => {
                                glyph.removeDrawingById(step.drawing);
                            });
                        } else if (step.op === 'relocate') {
                            outline('Relocate free drawing', () => {
                                const target = glyph.findDrawingById(
                                    step.drawing
                                );
                                if (target) {
                                    target.location = { wght: step.wght };
                                }
                            });
                        } else {
                            outline('Move point', () => {
                                moveFirstNode(
                                    glyph.findDrawingById(step.drawing),
                                    step.dx,
                                    step.dy
                                );
                            });
                        }
                        break;
                    case 'background': {
                        const foreground = atStation(step.master);
                        if (step.op === 'add') {
                            outline('Add background contour', () => {
                                const background =
                                    glyph.addBackgroundDrawing(foreground);
                                appendRect(
                                    background.addPath(true),
                                    [30, -120, 260, 80]
                                );
                            });
                        } else if (step.op === 'edit') {
                            outline('Move background point', () => {
                                moveFirstNode(
                                    foreground.backgroundDrawing,
                                    step.dx,
                                    step.dy
                                );
                            });
                        } else {
                            outline('Clear background', () => {
                                const background = foreground.backgroundDrawing;
                                while (background.shapes.length) {
                                    background.removeShape(0);
                                }
                            });
                        }
                        break;
                    }
                    case 'variation':
                        if (step.op === 'add') {
                            // As the editor's Add variation does: it makes the
                            // variation's drawings, one per station. The range
                            // stays between the stations: at a station inside it
                            // the text shows the variation, and the edits that
                            // open the glyph there would find no base glyph.
                            outline('Add variation', () => {
                                glyph.addFeatureVariation([
                                    { min: step.min, max: step.min + 150 }
                                ]);
                            });
                        } else if (step.op === 'remove') {
                            outline('Remove variation', () => {
                                glyph.removeFeatureVariation(
                                    glyph.featureVariations[0]
                                );
                            });
                        } else {
                            outline('Move point', () => {
                                moveFirstNode(
                                    glyph.featureVariations[0].findDrawingByStationId(
                                        step.master
                                    ),
                                    step.dx,
                                    step.dy
                                );
                            });
                        }
                        break;
                    case 'glyph-add':
                        font.addGlyph(step.name, 'Base');
                        break;
                    case 'glyph-delete':
                        font.deleteGlyphs([step.name]);
                        break;
                    case 'glyph-rename':
                        font.renameGlyphs(new Map([[step.name, step.to]]));
                        break;
                    case 'kern-group-delete':
                        transact(
                            'Delete kern group',
                            'keyboard-kerning-groups',
                            'kerning-groups',
                            () => {
                                const property =
                                    step.side === 'second'
                                        ? 'second_kern_groups'
                                        : 'first_kern_groups';
                                const groups = plain(font[property]) ?? {};
                                delete groups[step.group];
                                font[property] = groups;
                            }
                        );
                        break;
                    case 'feature-list':
                    case 'feature-prefix':
                    case 'feature-class':
                        transact(
                            'Edit features',
                            'feature-code',
                            'feature',
                            () => {
                                const features = plain(font.features);
                                if (step.kind === 'feature-list') {
                                    const list: any[] = features.features ?? [];
                                    if (step.op === 'add') {
                                        list.push([
                                            extra[0],
                                            { code: extra[1] }
                                        ]);
                                    } else if (step.op === 'remove') {
                                        features.features = list.filter(
                                            (entry) => entry[0] !== extra[0]
                                        );
                                    } else {
                                        features.features = [
                                            list.at(-1),
                                            ...list.slice(0, -1)
                                        ];
                                    }
                                } else if (step.kind === 'feature-prefix') {
                                    features.prefixes = {
                                        ...features.prefixes,
                                        languagesystems: {
                                            code: `${step.value % 2 ? dfltOnly : systems}\n# fuzz ${step.value}`
                                        }
                                    };
                                } else {
                                    features.classes = {
                                        ...features.classes,
                                        fuzz: { code: step.members.join(' ') }
                                    };
                                }
                                font.features = features;
                            }
                        );
                        break;
                    case 'station-metric':
                        fontInfo('Edit station metrics', () => {
                            const station = font.stations.find(
                                (item: any) => item.id === step.master
                            );
                            station.metrics = {
                                ...plain(station.metrics),
                                [step.key]: step.value
                            };
                        });
                        break;
                    case 'instance': {
                        // Font Info's own commit: the instances setter alone
                        // records nothing.
                        let list: any[] = plain(font.instances) ?? [];
                        if (step.op === 'add') {
                            list.push({
                                id: step.id,
                                name: { dflt: `Fuzz ${step.wght}` },
                                location: { wght: step.wght },
                                custom_names: {},
                                variable: false,
                                format_specific: {}
                            });
                        } else if (step.op === 'edit') {
                            list = list.map((instance) =>
                                instance.id === step.id
                                    ? {
                                          ...instance,
                                          name: { dflt: `Fuzz ${step.wght}` },
                                          location: {
                                              ...instance.location,
                                              wght: step.wght
                                          }
                                      }
                                    : instance
                            );
                        } else {
                            list = list.filter(
                                (instance) => instance.id !== step.id
                            );
                        }
                        w.fontInfoManager.commitInstancesListChange(
                            'Edit instances',
                            list
                        );
                        break;
                    }
                    case 'font-info':
                        fontInfo('Edit font info', () => {
                            if (step.field === 'designer') {
                                font.names = {
                                    ...plain(font.names),
                                    designer: { dflt: `Fuzz ${step.value}` }
                                };
                            } else if (step.field === 'version') {
                                font.version = [1, step.value % 1000];
                            } else {
                                font.custom_ot_values = {
                                    ...plain(font.custom_ot_values),
                                    os2_vendor_id: `FZ${String(step.value % 100).padStart(2, '0')}`
                                };
                            }
                        });
                        break;
                }
                if (wantPaint) {
                    await w.getCommittedChangeRefreshPromise?.();
                    const targetRev = Number(
                        w.fontManager?.currentFont?.compileRequestVersion ?? 0
                    );
                    if (
                        targetRev > preCompileVersion &&
                        latestCompiledRev < targetRev
                    ) {
                        await new Promise<void>((resolve) => {
                            const timer = setTimeout(resolve, 15000);
                            compiledWaiter = (rev) => {
                                if (rev >= targetRev) {
                                    clearTimeout(timer);
                                    compiledWaiter = null;
                                    resolve();
                                }
                            };
                        });
                    }
                    await new Promise<void>((resolve) => {
                        if (typeof requestAnimationFrame === 'function') {
                            requestAnimationFrame(() => resolve());
                        } else {
                            setTimeout(resolve, 0);
                        }
                    });
                }
                const appDurationMs =
                    actionStart !== undefined
                        ? performance.now() - actionStart
                        : performance.now() - appOpStart;
                if (wait) {
                    await bridge.waitForPendingCloudCommits?.();
                }
                const postCommitHash = wantPostHash
                    ? ((await w.__fuzzConvergeDigestCache
                          ?.readHash?.()
                          ?.catch(() => null)) ?? null)
                    : null;
                const log: any[] = bridge?._changeLog ?? [];
                const isUserHistoryEntry = (entry: any) =>
                    entry.historyAction === 'change' &&
                    entry.transactionLabel !== 'Glyph revision' &&
                    entry.transactionLabel !== 'Update cloud catalog' &&
                    entry.path !== 'fontDeps' &&
                    !String(entry.path || '').startsWith('glyphRevisions.') &&
                    !String(entry.path || '').startsWith('glyphCatalog.');
                const own = log.filter(isUserHistoryEntry);
                const last = own.at(-1);
                if (!last) {
                    return {
                        historyGlyph: null,
                        fontWide: false,
                        glyphWide: false,
                        postCommitHash,
                        appDurationMs,
                        syncDurationMs
                    };
                }
                const lastEntries = own.filter(
                    (entry) => entry.historyItemId === last.historyItemId
                );
                const hasNonGlyphPath = lastEntries.some(
                    (entry) => !String(entry.path || '').startsWith('glyphs.')
                );
                const glyphWide = lastEntries.some(
                    (entry) => entry.undoScope === 'glyph'
                );
                const stepGlyph =
                    'glyph' in step && step.glyph
                        ? (step as { glyph?: string }).glyph
                        : null;
                const fontScoped =
                    hasNonGlyphPath ||
                    lastEntries.some((entry) => entry.undoScope === 'font');
                const historyGlyph =
                    !stepGlyph || fontScoped ? null : stepGlyph;
                return {
                    historyGlyph,
                    fontWide: hasNonGlyphPath,
                    glyphWide,
                    postCommitHash,
                    appDurationMs,
                    syncDurationMs
                };
            } finally {
                restoreEndTx();
                window.removeEventListener(
                    'editingFontCompiled',
                    onPaintCompiled
                );
            }
        },
        {
            step: edit,
            awaitCloud,
            readPostCommitHash,
            awaitPaint,
            stationIds: FUZZ_STATIONS.map((station) => station.id),
            extra: FUZZ_EXTRA_FEATURE,
            systems: FUZZ_LANGUAGE_SYSTEMS,
            dfltOnly: FUZZ_LANGUAGE_SYSTEMS_DFLT_ONLY
        }
    );
}

/** Edits of font-wide data, made with `a` open in the editor. */
export function isFontWideFuzzEdit(edit: FuzzEdit): boolean {
    return (
        !('glyph' in edit) ||
        !edit.glyph ||
        edit.kind === 'kern-group' ||
        edit.kind === 'unicode' ||
        (edit.kind === 'guide' && edit.scope === 'station')
    );
}

/** The glyph a window opens before it makes this edit. */
export function fuzzEditOpenGlyph(edit: FuzzEdit): string {
    return isFontWideFuzzEdit(edit) ? 'a' : (edit as { glyph: string }).glyph;
}

/**
 * The binary truth: the editing font this window compiled, against a fresh
 * full compile of this window’s current document in the isolated compiler.
 * Both are shaped with the fuzz text at the comparison location; each
 * glyph’s outline and advance must match.
 */
export async function readCompiledOutlines(
    page: Page,
    options?: {
        skipFreshCompile?: boolean;
        skipSeedHash?: boolean;
        skipIfEditingFontUnchanged?: boolean;
        checkComposites?: boolean;
        skipReadIfNotCompileReady?: boolean;
        onlySeedHash?: boolean;
        onlyComposites?: boolean;
        awaitCompileReady?: boolean;
        awaitEditingFontChangeFromPrev?: boolean;
        readTiles?: {
            glyphNames: string[];
            fixedLocation: Record<string, number>;
            deferFixedOutlinesUntilClean?: boolean;
            onlyFixedOutlines?: boolean;
            awaitCleanMs?: number;
        };
        checkStateMachines?: { expectLinked: boolean };
        awaitEditingOutlinesMatch?: {
            expectedJson: string;
            timeoutMs: number;
        };
    }
): Promise<{
    editing: Array<{ path: string; advance: number }> | null;
    fresh: Array<{ path: string; advance: number }> | null;
    freshHash?: string | null;
    seedHash?: string | null;
    unchanged?: boolean;
    composites?: { mismatches: string[]; compileReady: boolean };
    tiles?: { staleNames: string[]; outlinesHash: string | null };
    stateMachineIssues?: string[];
    pendingSyncCount?: number;
    error?: string;
}> {
    const raw = await collectBinaryFacts(page, {
        skipBinary: true,
        readOutlines: {
            text: FUZZ_TEXT,
            location: FUZZ_COMPARE_LOCATION
        },
        skipFreshCompile: options?.skipFreshCompile === true,
        skipSeedHash: options?.skipSeedHash === true,
        skipIfEditingFontUnchanged:
            options?.skipIfEditingFontUnchanged === true,
        skipReadIfNotCompileReady: options?.skipReadIfNotCompileReady === true,
        onlySeedHash: options?.onlySeedHash === true,
        onlyComposites: options?.onlyComposites === true,
        awaitCompileReady: options?.awaitCompileReady === true,
        awaitEditingFontChangeFromPrev:
            options?.awaitEditingFontChangeFromPrev === true,
        checkComposites:
            options?.checkComposites === true
                ? FUZZ_COMPOSITES.concat(['adieresis.ss01'])
                : undefined,
        readTiles: options?.readTiles,
        checkStateMachines: options?.checkStateMachines,
        awaitEditingOutlinesMatch: options?.awaitEditingOutlinesMatch
    });
    const compiled = raw.compiledOutlines ?? {
        editing: null,
        fresh: null,
        freshHash: null,
        seedHash: null,
        ...(raw.error ? { error: raw.error } : {})
    };
    return {
        ...compiled,
        ...(raw.composites ? { composites: raw.composites } : {}),
        ...(raw.tiles ? { tiles: raw.tiles } : {}),
        ...(raw.stateMachineIssues
            ? { stateMachineIssues: raw.stateMachineIssues }
            : {}),
        ...(typeof raw.pendingSyncCount === 'number'
            ? { pendingSyncCount: raw.pendingSyncCount }
            : {})
    };
}

export async function readWorkerSeedHash(page: Page): Promise<string | null> {
    return (
        (
            await readCompiledOutlines(page, {
                skipFreshCompile: true,
                onlySeedHash: true
            })
        ).seedHash ?? null
    );
}

/**
 * Automatic composites must sit where recomposing them now would put them:
 * mismatches between stored and freshly computed placements and widths.
 * Also reports whether the window's editing compile is already settled so
 * callers can skip a separate `waitForEditingCompile` Playwright IPC.
 */
export async function readCompositesAndCompileReady(page: Page): Promise<{
    mismatches: string[];
    compileReady: boolean;
}> {
    const result = await readCompiledOutlines(page, {
        skipFreshCompile: true,
        skipSeedHash: true,
        checkComposites: true,
        onlyComposites: true
    });
    return result.composites ?? { mismatches: [], compileReady: false };
}

export async function readCompositionMismatches(page: Page): Promise<string[]> {
    return (await readCompositesAndCompileReady(page)).mismatches;
}

/**
 * A glyph- or drawing-level metrics key the check can evaluate (`=name`,
 * `==name`, `=name+10`, `=name-5`), as [source glyph, offset]; null otherwise.
 */
export function parseMetricsKey(value: unknown): [string, number] | null {
    const match =
        /^={0,2}\s*([A-Za-z0-9._-]+?)\s*(?:([+-])\s*(\d+(?:\.\d+)?))?$/.exec(
            String(value ?? '')
        );
    if (!match || !value) {
        return null;
    }
    const offset = match[3]
        ? Number(match[3]) * (match[2] === '-' ? -1 : 1)
        : 0;
    return [match[1], offset];
}

/** Keyed sidebearings that no longer match their source glyph. */
export function metricsKeyMismatches(snapshot: FuzzSnapshot): string[] {
    // Bounds from contours only (exact for lines and cubic curves); a drawing
    // with components is skipped.
    const bounds = (glyph: string, station: string) => {
        const drawing = (snapshot.glyphs[glyph] as any)?.[station];
        const shapes = drawing?.shapes ?? [];
        if (shapes.some((shape: any) => shape.reference)) {
            return null;
        }
        let minX = Infinity;
        let maxX = -Infinity;
        const addX = (x: number) => {
            if (x < minX) minX = x;
            if (x > maxX) maxX = x;
        };
        for (const shape of shapes) {
            const nodes: any[] = shape?.nodes ?? [];
            const n = nodes.length;
            if (!n) continue;
            const firstOn = nodes.findIndex((node) => node[2] !== 'O');
            if (firstOn < 0) continue;
            let prev = nodes[firstOn];
            addX(prev[0]);
            let offs: any[] = [];
            const steps = shape.closed !== false ? n : n - 1;
            for (let s = 1; s <= steps; s += 1) {
                const cur = nodes[(firstOn + s) % n];
                if (cur[2] === 'O') {
                    offs.push(cur);
                    continue;
                }
                addX(cur[0]);
                if (offs.length === 2) {
                    // Exact cubic Bezier X extrema for (p0, c0, c1, p1).
                    const p0 = prev[0];
                    const c0 = offs[0][0];
                    const c1 = offs[1][0];
                    const p1 = cur[0];
                    const a = -p0 + 3 * c0 - 3 * c1 + p1;
                    const b = 2 * (p0 - 2 * c0 + c1);
                    const c = c0 - p0;
                    const ts: number[] = [];
                    if (Math.abs(a) < 1e-12) {
                        if (Math.abs(b) > 1e-12) ts.push(-c / b);
                    } else {
                        const disc = b * b - 4 * a * c;
                        if (disc >= 0) {
                            const sq = Math.sqrt(disc);
                            ts.push((-b + sq) / (2 * a), (-b - sq) / (2 * a));
                        }
                    }
                    for (const t of ts) {
                        if (t > 0 && t < 1) {
                            const u = 1 - t;
                            addX(
                                u * u * u * p0 +
                                    3 * u * u * t * c0 +
                                    3 * u * t * t * c1 +
                                    t * t * t * p1
                            );
                        }
                    }
                } else if (offs.length === 1) {
                    const p0 = prev[0];
                    const c0 = offs[0][0];
                    const p1 = cur[0];
                    const denom = p0 - 2 * c0 + p1;
                    if (Math.abs(denom) > 1e-12) {
                        const t = (p0 - c0) / denom;
                        if (t > 0 && t < 1) {
                            const u = 1 - t;
                            addX(u * u * p0 + 2 * u * t * c0 + t * t * p1);
                        }
                    }
                }
                prev = cur;
                offs = [];
            }
        }
        if (!Number.isFinite(minX)) {
            return null;
        }
        return {
            left: minX,
            right: drawing.width - maxX
        };
    };
    const mismatches: string[] = [];
    for (const [glyph, props] of Object.entries(snapshot.props)) {
        if (!props) {
            continue;
        }
        const layerMeta = ((props as any).layers ?? {}) as Record<
            string,
            unknown[]
        >;
        for (const side of ['left', 'right'] as const) {
            const layerKeyIdx = side === 'left' ? 4 : 5;
            for (const { id } of FUZZ_STATIONS) {
                const rawKey =
                    layerMeta[id]?.[layerKeyIdx] ??
                    (props as any)?.[`${side}MetricsKey`];
                const key = parseMetricsKey(rawKey);
                if (!key) {
                    continue;
                }
                const [source, offset] = key;
                const keyed = bounds(glyph, id);
                const from = bounds(source, id);
                if (!keyed || !from) {
                    continue;
                }
                const expected = from[side] + offset;
                if (Math.abs(keyed[side] - expected) > 0.5) {
                    mismatches.push(
                        `${glyph}/${id} ${side} sidebearing ${keyed[side]}, key =${source}${offset || ''} gives ${expected}`
                    );
                }
            }
        }
    }
    return mismatches;
}

/**
 * Expected `font-deps` edges derived directly from the live model snapshot
 * (components across every drawing + glyph- and drawing-level metrics keys),
 * matching `buildFontDepsIndex` (`filesystem-plugins/cloud-font-deps.ts`).
 */
export function expectedFontDepsFromSnapshot(
    snapshot: FuzzSnapshot
): Record<string, Record<string, string>> {
    const liveNames = new Set(
        Object.entries(snapshot.glyphs)
            .filter(([, layers]) => layers !== null)
            .map(([name]) => name)
    );
    const merge = (
        prev: string | undefined,
        next: 'component' | 'metrics-key'
    ): string => (!prev || prev === next ? next : 'both');
    const result: Record<string, Record<string, string>> = {};
    for (const name of [...liveNames].sort()) {
        const targets: Record<string, string> = {};
        const layers = (snapshot.glyphs[name] ?? {}) as Record<string, any>;
        for (const drawing of Object.values(layers)) {
            for (const shape of drawing?.shapes ?? []) {
                const ref = shape?.reference;
                if (
                    typeof ref === 'string' &&
                    ref !== name &&
                    liveNames.has(ref)
                ) {
                    targets[ref] = merge(targets[ref], 'component');
                }
            }
        }
        const glyphProps = snapshot.props[name] as any;
        const addMetricsKeyDep = (rawKey: unknown) => {
            const parsed = parseMetricsKey(rawKey);
            if (parsed && parsed[0] !== name && liveNames.has(parsed[0])) {
                targets[parsed[0]] = merge(targets[parsed[0]], 'metrics-key');
            }
        };
        for (const side of ['leftMetricsKey', 'rightMetricsKey'] as const) {
            addMetricsKeyDep(glyphProps?.[side]);
        }
        for (const layerEntry of Object.values(
            (glyphProps?.layers ?? {}) as Record<string, unknown[]>
        )) {
            addMetricsKeyDep(layerEntry?.[4]);
            addMetricsKeyDep(layerEntry?.[5]);
        }
        const sortedTargets = Object.entries(targets).sort(([a], [b]) =>
            a.localeCompare(b)
        );
        if (sortedTargets.length) {
            result[name] = Object.fromEntries(sortedTargets);
        }
    }
    return result;
}

/** The glyphs whose normalised data differs between two snapshots. */
export function changedFuzzGlyphs(
    before: FuzzSnapshot,
    after: FuzzSnapshot
): string[] {
    return FUZZ_GLYPHS.filter(
        (name) =>
            JSON.stringify(before.glyphs[name]) !==
            JSON.stringify(after.glyphs[name])
    );
}

/** The last entries of this window’s change log, for failure reports. */
export async function readChangeLogTail(page: Page, count = 25) {
    return page.evaluate((limit) => {
        const log: any[] = (window as any).patchSyncEngine?._changeLog ?? [];
        return log
            .slice(-limit)
            .map((entry) =>
                [
                    entry.historyAction,
                    entry.historyItemId,
                    entry.windowId,
                    entry.transactionLabel,
                    entry.compileChangeSource ?? '',
                    entry.path,
                    JSON.stringify(entry.oldValue)?.slice(0, 80),
                    JSON.stringify(entry.newValue)?.slice(0, 80)
                ].join(' | ')
            );
    }, count);
}

/**
 * Why a window’s compiled font is stale: which glyphs its editing worker
 * holds differently from the fresh full-font worker (stale worker data),
 * and whether a recompile from the worker it has fixes the font (a compile
 * that never ran).
 */
export async function diagnoseStaleCompile(page: Page): Promise<string> {
    const workerDiff = await page.evaluate(
        async ({ names, location }) => {
            const w = window as any;
            const outlines = async (compiler: any) => {
                const response = await compiler.sendMessage({
                    type: 'getGlyphOutlines',
                    glyphNames: names,
                    location,
                    flattenComponents: true
                });
                return JSON.parse(response.outlinesJson || '[]') as Array<{
                    name: string;
                    shapes: unknown;
                    width: unknown;
                }>;
            };
            try {
                if (!w.fullFontCompilation?.isInitialized) {
                    return ['fullFontCompilation not initialized (lazy)'];
                }
                const editing = await outlines(w.fontCompilation);
                const fresh = await outlines(w.fullFontCompilation);
                return names.filter((name: string) => {
                    const pick = (list: any[]) =>
                        JSON.stringify(
                            list.find((item) => item.name === name) ?? null,
                            (key, value) =>
                                key === 'anchors' ? undefined : value
                        );
                    return pick(editing) !== pick(fresh);
                });
            } catch (error) {
                return [
                    `error: ${error instanceof Error ? error.message : String(error)}`
                ];
            }
        },
        { names: FUZZ_GLYPHS, location: FUZZ_COMPARE_LOCATION }
    );
    const workerStateDiag = await page.evaluate(async () => {
        const w = window as any;
        try {
            const unified =
                w.fontCompilation?.isSharedMemoryUnifiedMode?.() ?? null;
            const mirrorKind = w.fontManager?.workerMirrorState?.kind ?? null;
            const docCache = w.fontCompilation?._workerDocCacheState ?? null;
            const dump = await w.fontCompilation
                ?.sendMessage?.({ type: 'dumpWorkerCacheState' })
                ?.catch?.(() => null);
            const aDocLayer = w.currentFontModel
                ?.findGlyph?.('a')
                ?.findDrawingById?.('M1')
                ?.toJSON?.();
            const aDocNode0 = aDocLayer?.shapes?.[0]?.nodes?.[0] ?? null;
            const activeHandle =
                w.fontCompilation?.getActiveRustDocHandle?.() ?? null;
            const modelHandle = w.currentFontModel?.docHandle ?? null;
            const beforeSync = await w.fontCompilation
                ?.sendMessage?.({
                    type: 'getGlyphOutlines',
                    glyphNames: ['a'],
                    location: { wght: 400 },
                    flattenComponents: true
                })
                ?.catch?.(() => null);
            await w.fontCompilation
                ?.sendMessage?.({
                    type: 'syncSharedFont',
                    changedGlyphs: ['a'],
                    metaChanged: false
                })
                ?.catch?.(() => null);
            const afterSyncOnly = await w.fontCompilation
                ?.sendMessage?.({
                    type: 'getGlyphOutlines',
                    glyphNames: ['a'],
                    location: { wght: 400 },
                    flattenComponents: true
                })
                ?.catch?.(() => null);
            await w.fontCompilation
                ?.syncSharedFont?.({
                    changedGlyphs: ['a'],
                    metaChanged: false
                })
                ?.catch?.(() => null);
            const afterPublishAndSync = await w.fontCompilation
                ?.sendMessage?.({
                    type: 'getGlyphOutlines',
                    glyphNames: ['a'],
                    location: { wght: 400 },
                    flattenComponents: true
                })
                ?.catch?.(() => null);
            return `unified=${unified} mirror=${mirrorKind} handles=${activeHandle}/${modelHandle} aDocNode0=${JSON.stringify(aDocNode0)} beforeSync=${beforeSync?.outlinesJson?.slice(0, 170)} afterSyncOnly=${afterSyncOnly?.outlinesJson?.slice(0, 170)} afterPublishAndSync=${afterPublishAndSync?.outlinesJson?.slice(0, 170)} dumpEpochs=${JSON.stringify(dump?.dumpJson ? JSON.parse(dump.dumpJson).epochs : null)}`;
        } catch (error) {
            return `workerStateDiag error: ${error instanceof Error ? error.message : String(error)}`;
        }
    });
    // A recompile that fails is part of the answer, not a reason to stop.
    const recompileError = await page.evaluate(async () => {
        try {
            await (window as any).fontManager?.recompileEditingFont?.();
            return null;
        } catch (error) {
            return error instanceof Error ? error.message : String(error);
        }
    });
    await page.waitForTimeout(1500);
    const after = await readCompiledOutlines(page);
    const healed =
        !after.error &&
        JSON.stringify(after.editing) === JSON.stringify(after.fresh);
    // A compile that fails on a glyph names it: show that glyph's layers.
    const failing = [
        ...new Set(
            [
                ...String(after.error ?? '').matchAll(
                    /GlyphError\((?:\s|\\n)*([^,\s\\]+)/g
                )
            ].map((match) => match[1])
        )
    ];
    const layers = failing.length
        ? `\n${(await describeGlyphLayers(page, failing)).join('\n')}`
        : '';
    return `editing worker differs from fresh worker for: ${workerDiff.join(', ') || 'none'}; recompile ${healed ? 'fixes' : 'does not fix'} the font${recompileError ? ` (recompile failed: ${recompileError.slice(0, 300)})` : ''}; ${workerStateDiag}${layers}`;
}

/**
 * Each stored layer of these glyphs, as the model holds them: id, station
 * link, background flag, and per shape the point types (l line, c curve,
 * o off-curve, q quadratic; s smooth) or the component.
 */
export async function describeGlyphLayers(
    page: Page,
    glyphNames: string[]
): Promise<string[]> {
    return page.evaluate((names) => {
        const w = window as any;
        return names.map((name: string) => {
            const glyph = w.currentFontModel?.findGlyph?.(name);
            const layers = (glyph?.toJSON?.() ?? glyph?.data)?.layers ?? [];
            return `${name}:\n${layers
                .map(
                    (layer: any) =>
                        `  ${layer.id} ${layer.master?.type ?? ''} ${layer.master?.master ?? ''}${layer.is_background ? ' background' : ''}${layer.background_layer_id ? ` (background ${layer.background_layer_id})` : ''}: ${(
                            layer.shapes ?? []
                        )
                            .map((shape: any) =>
                                shape.reference
                                    ? `[${shape.reference}]`
                                    : `${shape.closed === false ? 'open ' : ''}${(
                                          shape.nodes ?? []
                                      )
                                          .map(
                                              (node: any) =>
                                                  `${String(node.nodetype ?? '')
                                                      .charAt(0)
                                                      .toLowerCase()}${node.smooth ? 's' : ''}`
                                          )
                                          .join('')}`
                            )
                            .join(' | ')}`
                )
                .join('\n')}`;
        });
    }, glyphNames);
}

/**
 * True when a metrics-key follower’s drawing changed only in width (and, when
 * `allowHorizontalShift` is true, a uniform horizontal shift across every
 * outline node, component translation, and anchor). Both shifted `prev` and
 * `next` are normalized with the same rounding precision so 3-decimal off-curve
 * coordinates (e.g. `.333` / `.667` from `segment-curve`) never false-fail.
 */
export function onlyMetricsKeyGeometryChanged(
    beforeValue: string | undefined,
    afterValue: string | undefined,
    allowHorizontalShift: boolean
): boolean {
    if (!beforeValue || !afterValue) {
        return false;
    }
    const prev = JSON.parse(beforeValue);
    const next = JSON.parse(afterValue);
    if (
        JSON.stringify({ ...prev, width: null }) ===
        JSON.stringify({ ...next, width: null })
    ) {
        return true;
    }
    if (!allowHorizontalShift) {
        return false;
    }
    let dx: number | null = null;
    for (let i = 0; i < (prev?.shapes?.length ?? 0) && dx === null; i++) {
        const prevShape = prev.shapes[i];
        const nextShape = next?.shapes?.[i];
        if (prevShape?.nodes?.length && nextShape?.nodes?.length) {
            dx = nextShape.nodes[0][0] - prevShape.nodes[0][0];
        } else if (prevShape?.translation && nextShape?.translation) {
            dx = nextShape.translation[0] - prevShape.translation[0];
        }
    }
    if (dx === null && prev?.anchors?.length && next?.anchors?.length) {
        dx = next.anchors[0][1] - prev.anchors[0][1];
    }
    const shift = dx ?? 0;
    const xClose = (prevX: unknown, nextX: unknown): boolean =>
        typeof prevX === 'number' &&
        typeof nextX === 'number' &&
        Math.abs(prevX + shift - nextX) <= 0.02;
    const prevShapes = prev?.shapes ?? [];
    const nextShapes = next?.shapes ?? [];
    if (prevShapes.length !== nextShapes.length) {
        return false;
    }
    for (let i = 0; i < prevShapes.length; i++) {
        const ps = prevShapes[i];
        const ns = nextShapes[i];
        if (ps?.reference || ns?.reference) {
            if (ps?.translation && ns?.translation) {
                if (!xClose(ps.translation[0], ns.translation[0])) {
                    return false;
                }
            }
        } else {
            const pNodes = ps?.nodes ?? [];
            const nNodes = ns?.nodes ?? [];
            if (pNodes.length !== nNodes.length) {
                return false;
            }
            for (let j = 0; j < pNodes.length; j++) {
                if (!xClose(pNodes[j]?.[0], nNodes[j]?.[0])) {
                    return false;
                }
            }
        }
    }
    const prevAnchors = prev?.anchors ?? [];
    const nextAnchors = next?.anchors ?? [];
    if (prevAnchors.length !== nextAnchors.length) {
        return false;
    }
    for (let i = 0; i < prevAnchors.length; i++) {
        if (!xClose(prevAnchors[i]?.[1], nextAnchors[i]?.[1])) {
            return false;
        }
    }
    // FH-142: Every shifted x coordinate matched within 0.02 (covering 2-decimal
    // snapshot rounding on fractional LSB shifts from rotate); zero out x slots
    // so the structural check still enforces exact equality on y, types, guides,
    // references, and anchor names.
    const stripX = (drawing: any) => ({
        ...drawing,
        width: null,
        shapes: (drawing?.shapes ?? []).map((shape: any) =>
            shape?.reference
                ? {
                      ...shape,
                      translation: shape.translation
                          ? [0, shape.translation[1]]
                          : shape.translation
                  }
                : {
                      ...shape,
                      nodes: (shape?.nodes ?? []).map((node: any[]) => [
                          0,
                          ...node.slice(1)
                      ])
                  }
        ),
        anchors: (drawing?.anchors ?? []).map((anchor: any[]) => [
            anchor[0],
            0,
            anchor[2]
        ])
    });
    return JSON.stringify(stripX(prev)) === JSON.stringify(stripX(next));
}
