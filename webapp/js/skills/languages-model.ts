/**
 * Pure state, read-back, missing-character detection, and change planning for
 * the Manage Languages dialog.
 *
 * Only two things are saved in the font:
 *  1. Target languages + support level (`space.counterpunch.languages` -> `targets`),
 *     so Counterpunch can notify the user whenever a language definition adds new
 *     characters or a required glyph is missing.
 *  2. Composition output preference (`space.counterpunch.ccmp` -> `composition_output`),
 *     shared with Manage Character Sets, governing how *newly added* composite
 *     letters are built (`ccmp` vs `materialized`).
 *
 * Every shape choice, number set, and extra is read back from glyph names,
 * components, italic angle, and per-glyph stand-in hints when a single form is
 * ambiguous.
 */

import type { CompositionOutput } from './composition-planner';
import { ccmpShellNames } from './ccmp-shells';
import {
    parseFontFeatures,
    planFeatureAwareSuffixRenames,
    type FigureFeatureAnalysis,
    type ParsedFeatures
} from './feature-code-reader';
import {
    getRustDocBackend,
    getRustDocMetaRevision,
    getRustDocRevision
} from '../rust-doc-store';
import type {
    LanguageEntry,
    LanguagesCatalog,
    ScriptDataKey
} from './languages-data';

export type SkillKey = 'latin' | 'cyrillic' | 'greek' | 'arabic';
export type SupportLevel = 'letters' | 'everyday' | 'complete';
export type FigureSetKey = 'lf' | 'tf' | 'osf' | 'tosf';
export type CyrillicTradKey =
    'east_slavic' | 'bulgarian' | 'serbian' | 'macedonian';

export const LANGUAGES_PLUGIN_ID = 'space.counterpunch.languages';
export const LANGUAGES_TARGETS_SETTING = 'targets';
export const LANGUAGES_HINTS_SETTING = 'standin_hints';
export const CCMP_PLUGIN_ID = 'space.counterpunch.ccmp';
export const COMPOSITION_OUTPUT_SETTING = 'composition_output';
export const LCG_BASE_ID = 'space.counterpunch.lcg';

export const DIGITS = [
    'zero',
    'one',
    'two',
    'three',
    'four',
    'five',
    'six',
    'seven',
    'eight',
    'nine'
] as const;

export interface SkillDefinition {
    k: SkillKey;
    id: string;
    name: string;
    sample: string;
    data: ScriptDataKey;
    rtl: boolean;
    inherits: readonly string[];
    baseline: string;
    groups: readonly string[];
}

export const SHIPPED_SKILLS: readonly SkillDefinition[] = [
    {
        k: 'latin',
        id: 'space.counterpunch.latin',
        name: 'Latin',
        sample: 'Aa',
        data: 'Latn',
        rtl: false,
        inherits: [LCG_BASE_ID],
        baseline: 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz',
        groups: [
            'Europe',
            'Americas',
            'Sub-Saharan Africa',
            'East & Southeast Asia',
            'South Asia',
            'Middle East & North Africa',
            'Caucasus & Central Asia',
            'Pacific',
            'Historical'
        ]
    },
    {
        k: 'cyrillic',
        id: 'space.counterpunch.cyrillic',
        name: 'Cyrillic',
        sample: 'Жж',
        data: 'Cyrl',
        rtl: false,
        inherits: [LCG_BASE_ID],
        baseline:
            'АБВГДЕЖЗИЙКЛМНОПРСТУФХЦЧШЩЪЫЬЭЮЯабвгдежзийклмнопрстуфхцчшщъыьэюя',
        groups: ['Europe', 'Caucasus & Central Asia', 'East & Southeast Asia']
    },
    {
        k: 'greek',
        id: 'space.counterpunch.greek',
        name: 'Greek',
        sample: 'Ωω',
        data: 'Grek',
        rtl: false,
        inherits: [LCG_BASE_ID],
        baseline: '',
        groups: ['Europe', 'Historical']
    },
    {
        k: 'arabic',
        id: 'space.counterpunch.arabic',
        name: 'Arabic',
        sample: 'عربي',
        data: 'Arab',
        rtl: true,
        inherits: [],
        baseline: '',
        groups: [
            'Middle East & North Africa',
            'South Asia',
            'Sub-Saharan Africa',
            'East & Southeast Asia',
            'Caucasus & Central Asia'
        ]
    }
] as const;

export const LCG_SKILLS: readonly SkillKey[] = ['latin', 'cyrillic', 'greek'];

export const SKILL_BY_KEY: Record<SkillKey, SkillDefinition> =
    Object.fromEntries(SHIPPED_SKILLS.map((s) => [s.k, s])) as Record<
        SkillKey,
        SkillDefinition
    >;

export interface SupportLevelDef {
    id: SupportLevel;
    label: string;
    desc: string;
}

export const SUPPORT_LEVELS: readonly SupportLevelDef[] = [
    {
        id: 'letters',
        label: 'Letters',
        desc: 'Just the alphabet and accents.'
    },
    {
        id: 'everyday',
        label: 'Everyday text',
        desc: 'Letters, plus punctuation, numbers and currency.'
    },
    {
        id: 'complete',
        label: 'Complete',
        desc: 'Everything above, plus loanword letters.'
    }
];

export interface FigureSetDef {
    s: FigureSetKey;
    label: string;
    desc: string;
    keys: readonly string[];
}

const figureKeys = (suffix: FigureSetKey): string[] =>
    DIGITS.map((d) => `fig_${d}_${suffix}`);

export const FIGURE_SETS: readonly FigureSetDef[] = [
    {
        s: 'lf',
        label: 'Proportional lining',
        desc: 'Capital height, natural widths. Best for headings and UI.',
        keys: figureKeys('lf')
    },
    {
        s: 'tf',
        label: 'Tabular lining',
        desc: 'Capital height, equal widths so columns line up.',
        keys: figureKeys('tf')
    },
    {
        s: 'osf',
        label: 'Proportional oldstyle',
        desc: 'Lowercase height with ascenders and descenders. Best for books.',
        keys: figureKeys('osf')
    },
    {
        s: 'tosf',
        label: 'Tabular oldstyle',
        desc: 'Lowercase height, equal widths for tables in running text.',
        keys: figureKeys('tosf')
    }
];

export interface ArabicConnectionDef {
    id: string;
    title: string;
    desc: string;
    glyphs: readonly string[];
}

export const ARABIC_CONNECTIONS: readonly ArabicConnectionDef[] = [
    {
        id: 'high1',
        title: 'High connection',
        desc: 'On tooth letters the stroke rises and joins the following letter above the baseline.',
        glyphs: ['behDotless-ar.medi.conn-high1-1', 'reh-ar.fina.conn-high1-2']
    },
    {
        id: 'hah',
        title: 'Hah connection',
        desc: 'Initial beh and lam join a following medial hah at the top of its stroke.',
        glyphs: [
            'behDotless-ar.init.conn-hah-1',
            'lam-ar.init.conn-hah-1',
            'hah-ar.medi.conn-hah-2'
        ]
    }
];

export interface PairOption {
    id: string;
    label: string;
    glyph: readonly string[];
    desc: string;
    alt: readonly string[];
    forLangs?: readonly string[];
    when?: (lang: LanguageEntry) => boolean;
}

export interface PairQuestionDef {
    id: string;
    title: string;
    ask: string;
    chars?: readonly string[];
    needs?: readonly string[];
    hint: string;
    options: readonly [PairOption, PairOption];
}

export const PAIR_QUESTIONS: Partial<
    Record<SkillKey, readonly PairQuestionDef[]>
> = {
    latin: [
        {
            id: 'eng',
            title: 'Capital Eng (Ŋ)',
            ask: 'Which capital Eng shape is your main one?',
            chars: ['Ŋ', 'ŋ'],
            hint: 'Eng',
            options: [
                {
                    id: 'sami',
                    label: 'European / Sami',
                    glyph: ['eng_sami'],
                    desc: 'N-shaped with a descending tail. Used in Northern Sami.',
                    alt: ['Eng.loclNSM'],
                    when: (l) => l.regions.includes('Europe')
                },
                {
                    id: 'african',
                    label: 'African',
                    glyph: ['eng_african'],
                    desc: 'Enlarged lowercase ŋ. Used in Ewe, Bambara, Fulah and other African languages.',
                    alt: ['Eng.loclEWE'],
                    when: (l) => !l.regions.includes('Europe')
                }
            ]
        },
        {
            id: 'ogonek',
            title: 'Ogonek (Ą Ę Į Ų)',
            ask: 'Where does the ogonek sit on vowels?',
            chars: ['Ą', 'Ę', 'Į', 'Ų', 'ą', 'ę', 'į', 'ų'],
            hint: 'Aogonek',
            options: [
                {
                    id: 'euro',
                    label: 'European',
                    glyph: ['aogonek_euro'],
                    desc: 'On the right side. Used in Polish and Lithuanian.',
                    alt: [
                        'Aogonek.loclPLK',
                        'aogonek.loclPLK',
                        'Eogonek.loclPLK',
                        'eogonek.loclPLK'
                    ],
                    when: (l) => !l.regions.includes('Americas')
                },
                {
                    id: 'navajo',
                    label: 'North American',
                    glyph: ['aogonek_navajo'],
                    desc: 'Centered underneath. Used in Navajo and Apache.',
                    alt: [
                        'Aogonek.loclNAV',
                        'aogonek.loclNAV',
                        'Eogonek.loclNAV',
                        'eogonek.loclNAV'
                    ],
                    when: (l) => l.regions.includes('Americas')
                }
            ]
        },
        {
            id: 'comma',
            title: 'Cedilla or comma (Ļ Ņ Ķ)',
            ask: 'Which mark sits under L, N and K?',
            chars: ['Ļ', 'ļ', 'Ņ', 'ņ', 'Ķ', 'ķ', 'Ģ', 'ģ'],
            hint: 'Lcommaaccent',
            options: [
                {
                    id: 'latvian',
                    label: 'Comma below',
                    glyph: ['lcomma_latvian'],
                    desc: 'Small comma below. Used in Latvian and Livonian.',
                    alt: [
                        'Lcommaaccent.loclLVI',
                        'lcommaaccent.loclLVI',
                        'Ncommaaccent.loclLVI',
                        'ncommaaccent.loclLVI'
                    ],
                    when: (l) => !l.regions.includes('Pacific')
                },
                {
                    id: 'marshallese',
                    label: 'Cedilla',
                    glyph: ['lcomma_marshallese'],
                    desc: 'Curved cedilla. Used in Marshallese.',
                    alt: [
                        'Lcommaaccent.loclMAH',
                        'lcommaaccent.loclMAH',
                        'Ncommaaccent.loclMAH',
                        'ncommaaccent.loclMAH'
                    ],
                    when: (l) => l.regions.includes('Pacific')
                }
            ]
        }
    ],
    arabic: [
        {
            id: 'ar_num',
            title: 'Numbers ۴ ۶ ۷',
            ask: 'Which shape for 4, 6 and 7 is your main one?',
            needs: ['urd_Arab', 'pes_Arab', 'prs_Arab'],
            hint: 'fourFarsi-ar',
            options: [
                {
                    id: 'persian',
                    label: 'Persian',
                    glyph: ['fa_four', 'fa_six', 'fa_seven'],
                    desc: 'Used in Persian and Dari.',
                    alt: [
                        'fourFarsi-ar.loclFAR',
                        'sixFarsi-ar.loclFAR',
                        'sevenFarsi-ar.loclFAR'
                    ],
                    forLangs: ['pes_Arab', 'prs_Arab']
                },
                {
                    id: 'urdu',
                    label: 'Urdu',
                    glyph: ['ur_four', 'ur_six', 'ur_seven'],
                    desc: 'Open 4, looped 6 and curved 7. Used in Urdu.',
                    alt: [
                        'fourFarsi-ar.loclURD',
                        'sixFarsi-ar.loclURD',
                        'sevenFarsi-ar.loclURD'
                    ],
                    forLangs: ['urd_Arab']
                }
            ]
        }
    ]
};

export interface CyrillicTradDef {
    label: string;
    tag: string;
    desc: string;
}

export const CYRILLIC_TRADS: Record<CyrillicTradKey, CyrillicTradDef> = {
    east_slavic: {
        label: 'East Slavic',
        tag: 'RUS',
        desc: 'Russian, Ukrainian, Belarusian and most Cyrillic languages.'
    },
    bulgarian: {
        label: 'Bulgarian',
        tag: 'BGR',
        desc: 'Narrower, more Latin-like lowercase in upright and italic.'
    },
    serbian: {
        label: 'Serbian',
        tag: 'SRB',
        desc: 'Distinct italic б, г, д, п, т.'
    },
    macedonian: {
        label: 'Macedonian',
        tag: 'MKD',
        desc: 'Like Serbian, with its own italic г and horizontal-bar б.'
    }
};

const BULGARIAN_UPRIGHT_CYRILLIC = [
    've-cy',
    'ghe-cy',
    'de-cy',
    'zhe-cy',
    'ze-cy',
    'ii-cy',
    'ka-cy',
    'el-cy',
    'pe-cy',
    'te-cy',
    'tse-cy',
    'sha-cy',
    'shcha-cy',
    'yu-cy'
];
const BULGARIAN_ITALIC_CYRILLIC = [
    've-cy',
    'ghe-cy',
    'de-cy',
    'zhe-cy',
    'ze-cy',
    'ii-cy',
    'pe-cy',
    'te-cy',
    'sha-cy',
    'shcha-cy',
    'iu-cy'
];
const SOUTH_SLAVIC_ITALIC_CYRILLIC = [
    'be-cy',
    'ghe-cy',
    'de-cy',
    'pe-cy',
    'te-cy'
];
const SOUTH_SLAVIC_UPRIGHT_CYRILLIC = ['be-cy'];

export function cyrillicAltGlyphs(
    trad: CyrillicTradKey,
    main: CyrillicTradKey,
    style: 'upright' | 'italic'
): string[] {
    const tag = CYRILLIC_TRADS[trad].tag;
    const base =
        trad === 'bulgarian'
            ? style === 'italic'
                ? BULGARIAN_ITALIC_CYRILLIC
                : BULGARIAN_UPRIGHT_CYRILLIC
            : trad === 'east_slavic' && main === 'bulgarian'
              ? BULGARIAN_UPRIGHT_CYRILLIC
              : style === 'italic'
                ? SOUTH_SLAVIC_ITALIC_CYRILLIC
                : SOUTH_SLAVIC_UPRIGHT_CYRILLIC;
    return base.map((g) => `${g}.locl${tag}`);
}

export interface SavedTargetsRecord {
    level: SupportLevel;
    targets: Record<SkillKey, string[]>;
}

export interface ChoiceState {
    main: string | null;
    alt: boolean | null;
    alts: Partial<Record<CyrillicTradKey, boolean>>;
    confirmed: boolean;
}

export interface LcgExtrasState {
    def: FigureSetKey;
    sets: Record<FigureSetKey, boolean>;
    zero: boolean;
    fractions: boolean;
    scripts: boolean;
    smallcaps: boolean;
    caps: boolean;
}

export interface FontFigureDetection {
    widths: number[];
    tabular: boolean;
    zeroTop: number;
    cap: number;
    oldstyle: boolean;
}

export interface FontInspection {
    name: string;
    glyphNames: Set<string>;
    codepoints: Set<number>;
    drawnGlyphs: Set<string>;
    components: Record<string, string[]>;
    italicAngle: number;
    hints: Record<string, string>;
    savedTargets: SavedTargetsRecord | null;
    savedCompositionOutput: CompositionOutput | null;
    inferredCompositionOutput: CompositionOutput;
    figureDetection: FontFigureDetection | null;
    parsedFeatures: ParsedFeatures;
    /** Number of unconventional feature suffixes Convert to Counterpunch can normalize. */
    featureSuffixRenameCount: number;
    /** True when the font has features/suffixes that benefit from Convert to Counterpunch. */
    needsConvertToCounterpunch: boolean;
}

export interface LanguagesState {
    skill: SkillKey;
    step: 1 | 2 | 3;
    level: SupportLevel;
    compositionOutput: CompositionOutput;
    picks: Record<SkillKey, string[]>;
    choices: Record<string, ChoiceState>;
    lcg: LcgExtrasState;
    arabic: Record<string, boolean>;
    onboard: Record<string, boolean>;
    appliedMain: Record<string, string>;
    appliedDef: FigureSetKey | null;
    readLog: string[];
    inspection: FontInspection;
}

export interface MissingLanguageItem {
    lang: LanguageEntry;
    missingChars: string[];
    missingCodepoints: number[];
}

export interface MissingLanguageReport {
    totalChars: number;
    totalLanguages: number;
    setupCount: number;
    needsAttention: boolean;
    bySkill: Record<SkillKey, MissingLanguageItem[]>;
    allMissingCodepoints: number[];
}

interface FontLikeGlyph {
    name: string;
    codepoints?: number[];
    drawings?: Array<{
        width?: number;
        paths?: Array<{ nodes?: Array<{ x: number; y: number }> }>;
        components?: Array<{ reference?: string }>;
    }>;
}

/** Minimal font interface so this module stays unit-testable without a full Font instance. */
export interface FontLike {
    /** Rust document behind the font; plain test fonts have none. */
    docHandle?: number;
    toJSON?(): object;
    findGlyph?(name: string): FontLikeGlyph | undefined;
    names?: object;
    upm?: number;
    italicAngle?: number;
    features?: Parameters<typeof ccmpShellNames>[0];
    counterpunchManagesFeatures?: boolean;
    stations?: Array<{
        id?: string;
        metrics?: object;
    }>;
    glyphs?: FontLikeGlyph[];
    _listSparseCatalogGlyphs?(): Array<{ name: string; codepoints: number[] }>;
    getPluginSetting?(pluginId: string, settingId: string): unknown;
}

/** The catalog’s raw character lists that a support level asks for. */
function levelLists(
    lang: LanguageEntry,
    level: SupportLevel,
    catalog: LanguagesCatalog
): Array<string | undefined> {
    const lists: Array<string | undefined> = [lang.base, lang.m];
    if (level !== 'letters') {
        lists.push(
            catalog.str[lang.p],
            catalog.str[lang.d],
            catalog.str[lang.c]
        );
    }
    if (level === 'complete') {
        lists.push(lang.a);
    }
    return lists;
}

export function levelTokens(
    lang: LanguageEntry,
    level: SupportLevel,
    catalog: LanguagesCatalog
): string[] {
    const out: string[] = [];
    for (const raw of levelLists(lang, level, catalog)) {
        if (!raw) continue;
        for (const token of raw.split(' ')) {
            const clean = token.replace(/\u25CC/g, '');
            if (clean) out.push(clean);
        }
    }
    return out;
}

/** Unique characters per raw list. Only the catalog’s own lists get in here. */
const listChars = new Map<string, readonly string[]>();

function charsOfList(raw: string): readonly string[] {
    let chars = listChars.get(raw);
    if (!chars) {
        chars = [...new Set(raw.replace(/[ {}\u25CC]/g, ''))];
        listChars.set(raw, chars);
    }
    return chars;
}

export function languageChars(
    lang: LanguageEntry,
    level: SupportLevel,
    catalog: LanguagesCatalog
): string[] {
    const seen = new Set<string>();
    for (const raw of levelLists(lang, level, catalog)) {
        if (!raw) continue;
        for (const ch of charsOfList(raw)) seen.add(ch);
    }
    return [...seen];
}

export function coversLanguage(
    lang: LanguageEntry,
    fontChars: ReadonlySet<string>,
    level: SupportLevel,
    catalog: LanguagesCatalog
): boolean {
    for (const raw of levelLists(lang, level, catalog)) {
        if (!raw) continue;
        for (const ch of charsOfList(raw)) {
            if (!fontChars.has(ch)) return false;
        }
    }
    return true;
}

export function missingCharsForLanguage(
    lang: LanguageEntry,
    fontChars: ReadonlySet<string>,
    level: SupportLevel,
    catalog: LanguagesCatalog
): string[] {
    return languageChars(lang, level, catalog).filter(
        (ch) => !fontChars.has(ch)
    );
}

function isSupportLevel(value: unknown): value is SupportLevel {
    return value === 'letters' || value === 'everyday' || value === 'complete';
}

export function parseSavedTargets(raw: unknown): SavedTargetsRecord | null {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const rec = raw as Record<string, unknown>;
    if (!isSupportLevel(rec.level)) return null;
    if (
        !rec.targets ||
        typeof rec.targets !== 'object' ||
        Array.isArray(rec.targets)
    ) {
        return null;
    }
    const rawTargets = rec.targets as Record<string, unknown>;
    const targets: Record<SkillKey, string[]> = {
        latin: [],
        cyrillic: [],
        greek: [],
        arabic: []
    };
    for (const s of SHIPPED_SKILLS) {
        const list = rawTargets[s.k];
        if (Array.isArray(list)) {
            targets[s.k] = list.filter(
                (item): item is string => typeof item === 'string'
            );
        }
    }
    return { level: rec.level, targets };
}

export function parseHints(raw: unknown): Record<string, string> {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
        if (typeof v === 'string') out[k] = v;
    }
    return out;
}

function parseCompositionOutput(raw: unknown): CompositionOutput | null {
    if (raw === 'ccmp' || raw === 'materialized' || raw === 'none') {
        return raw;
    }
    return null;
}

export function inspectFont(font: FontLike): FontInspection {
    const glyphNames = new Set<string>();
    const codepoints = new Set<number>();
    const drawnGlyphs = new Set<string>();
    const components: Record<string, string[]> = {};
    let hasMaterializedComposite = false;

    const shells = ccmpShellNames(font.features);
    const glyphs = font.glyphs || [];
    for (const g of glyphs) {
        if (!g?.name) continue;
        glyphNames.add(g.name);
        for (const cp of g.codepoints || []) {
            if (typeof cp === 'number' && cp >= 0) {
                codepoints.add(cp);
            }
        }
        const firstDrawing = g.drawings?.[0];
        const pathCount = firstDrawing?.paths?.length || 0;
        const compRefs = (firstDrawing?.components || [])
            .map((c) => c.reference)
            .filter((r): r is string => typeof r === 'string' && r.length > 0);
        if (pathCount > 0 || compRefs.length > 0) {
            drawnGlyphs.add(g.name);
        }
        if (compRefs.length > 0) {
            components[g.name] = compRefs;
            if ((g.codepoints || []).length > 0) {
                hasMaterializedComposite = true;
            }
        }
    }
    // Include unloaded glyphs from the sparse catalog so cold-load inspection
    // sees the full font repertoire before all glyphs have hydrated.
    for (const entry of font._listSparseCatalogGlyphs?.() || []) {
        if (!entry?.name) continue;
        const alreadyLoaded = glyphNames.has(entry.name);
        glyphNames.add(entry.name);
        for (const cp of entry.codepoints || []) {
            if (typeof cp === 'number' && cp >= 0) {
                codepoints.add(cp);
            }
        }
        if (!alreadyLoaded && !shells.has(entry.name)) {
            drawnGlyphs.add(entry.name);
        }
    }

    // Measure 0-9 widths and 0 height for figure-set onboarding hint.
    let figureDetection: FontFigureDetection | null = null;
    const digitWidths: number[] = [];
    let zeroTop = 0;
    for (const d of DIGITS) {
        const g = glyphs.find((item) => item.name === d);
        const drawing = g?.drawings?.[0];
        if (drawing && typeof drawing.width === 'number') {
            digitWidths.push(Math.round(drawing.width));
        }
        if (d === 'zero' && drawing?.paths?.length) {
            let maxY = -Infinity;
            for (const p of drawing.paths) {
                for (const n of p.nodes || []) {
                    if (typeof n.y === 'number' && n.y > maxY) maxY = n.y;
                }
            }
            if (Number.isFinite(maxY)) zeroTop = Math.round(maxY);
        }
    }
    if (digitWidths.length >= 4) {
        const minW = Math.min(...digitWidths);
        const maxW = Math.max(...digitWidths);
        const metricsObj = font.stations?.[0]?.metrics as
            { CapHeight?: number; capHeight?: number } | undefined;
        const cap = Math.round(
            metricsObj?.CapHeight ?? metricsObj?.capHeight ?? 700
        );
        const tabular = maxW - minW <= 8;
        const oldstyle = zeroTop > 0 && cap > 0 && zeroTop < cap * 0.82;
        figureDetection = {
            widths: digitWidths,
            tabular,
            zeroTop,
            cap,
            oldstyle
        };
    }

    const savedCompositionOutput = parseCompositionOutput(
        font.getPluginSetting?.(CCMP_PLUGIN_ID, COMPOSITION_OUTPUT_SETTING)
    );
    const inferredCompositionOutput: CompositionOutput =
        savedCompositionOutput ??
        (shells.size > 0
            ? 'ccmp'
            : hasMaterializedComposite
              ? 'materialized'
              : 'ccmp');

    const namesObj = font.names as
        | {
              familyName?: Record<string, string> | string;
              family_name?: Record<string, string> | string;
          }
        | undefined;
    const familyName = namesObj?.familyName ?? namesObj?.family_name;
    const name =
        typeof familyName === 'string'
            ? familyName
            : familyName && typeof familyName === 'object'
              ? familyName.dflt || Object.values(familyName)[0] || 'Untitled'
              : 'Untitled';

    const encodedGlyphNames = new Set<string>();
    for (const g of glyphs) {
        if (g?.name && (g.codepoints || []).length > 0) {
            encodedGlyphNames.add(g.name);
        }
    }
    for (const entry of font._listSparseCatalogGlyphs?.() || []) {
        if (entry?.name && (entry.codepoints || []).length > 0) {
            encodedGlyphNames.add(entry.name);
        }
    }

    const parsedFeatures = parseFontFeatures(font.features);
    const featureSuffixRenames = planFeatureAwareSuffixRenames(
        font.features,
        glyphNames,
        encodedGlyphNames
    );
    const hasAnyFeatures = Boolean(font.features?.features?.length);
    const managesFeatures = font.counterpunchManagesFeatures === true;
    const needsConvertToCounterpunch =
        featureSuffixRenames.size > 0 ||
        (hasAnyFeatures &&
            !managesFeatures &&
            font.counterpunchManagesFeatures !== undefined);

    return {
        name,
        glyphNames,
        codepoints,
        drawnGlyphs,
        components,
        italicAngle:
            typeof font.italicAngle === 'number' ? font.italicAngle : 0,
        hints: parseHints(
            font.getPluginSetting?.(
                LANGUAGES_PLUGIN_ID,
                LANGUAGES_HINTS_SETTING
            )
        ),
        savedTargets: parseSavedTargets(
            font.getPluginSetting?.(
                LANGUAGES_PLUGIN_ID,
                LANGUAGES_TARGETS_SETTING
            )
        ),
        savedCompositionOutput,
        inferredCompositionOutput,
        figureDetection,
        parsedFeatures,
        featureSuffixRenameCount: featureSuffixRenames.size,
        needsConvertToCounterpunch
    };
}

export function countSetupItems(state: LanguagesState): number {
    let count = 0;
    for (const s of SHIPPED_SKILLS) {
        if (state.onboard[`targets:${s.k}`]) count++;
        if (!isSkillUsed(state, s.k)) continue;
        for (const q of PAIR_QUESTIONS[s.k] || []) {
            if (state.onboard[q.id]) count++;
        }
        if (s.k === 'cyrillic' && state.onboard.cyr_trad) count++;
    }
    if (state.onboard.figures && isLcgUsed(state)) count++;
    return count;
}

/** Glyphs whose being drawn decides a setup question in the report. */
const REPORT_DRAWN_GLYPHS: readonly string[] = [
    'zero',
    'be-cy',
    ...Object.values(PAIR_QUESTIONS).flatMap((questions) =>
        (questions ?? []).map((q) => q.hint)
    )
];

/**
 * Everything the missing-language report reads from a font:
 *  - `metaRevision`: features, saved targets and hints, and the sparse catalog
 *  - `glyphs`: every loaded glyph’s name and codepoints
 *  - `drawn`: which glyphs behind a setup question have an outline
 * `docHandle` tells fonts apart; handles are never reused.
 */
interface LanguageReportInputs {
    catalog: LanguagesCatalog;
    docHandle: number;
    docRevision: number;
    metaRevision: number;
    glyphs: string;
    drawn: string;
}

let lastReport: {
    inputs: LanguageReportInputs;
    report: MissingLanguageReport;
} | null = null;

function readReportInputs(
    font: FontLike,
    catalog: LanguagesCatalog
): LanguageReportInputs | null {
    const docHandle = font.docHandle;
    const backend = docHandle ? getRustDocBackend() : null;
    if (!docHandle || !backend?.doc_glyph_feature_snapshot_json) return null;
    return {
        catalog,
        docHandle,
        docRevision: getRustDocRevision(docHandle),
        metaRevision: getRustDocMetaRevision(docHandle),
        glyphs: backend.doc_glyph_feature_snapshot_json(docHandle),
        drawn: REPORT_DRAWN_GLYPHS.filter((name) => {
            const drawing = font.findGlyph?.(name)?.drawings?.[0];
            return drawing?.paths?.length || drawing?.components?.length;
        }).join(' ')
    };
}

/**
 * The font lists an unloaded glyph only once the live room catalog names it
 * too, and that catalog can change without a new document revision. A report
 * made while the two differ must not be kept.
 */
function sparseCatalogIsSettled(font: FontLike): boolean {
    const raw = font.toJSON?.() as
        | {
              glyphCatalog?: Record<
                  string,
                  { name?: string; deleted?: boolean }
              >;
          }
        | undefined;
    const listed = new Set<string>();
    for (const entry of font._listSparseCatalogGlyphs?.() || []) {
        listed.add(entry.name);
    }
    return Object.values(raw?.glyphCatalog || {}).every(
        (entry) =>
            !entry?.name ||
            entry.deleted === true ||
            listed.has(entry.name) ||
            !!font.findGlyph?.(entry.name)
    );
}

/**
 * The missing-language report of a font, or the last one while nothing it
 * depends on changed: outline edits, which run this on every commit, don’t
 * scan the font and the catalog again.
 */
export function computeMissingLanguageChars(
    font: FontLike | null | undefined,
    catalog: LanguagesCatalog | null | undefined
): MissingLanguageReport {
    if (!font || !catalog) return scanMissingLanguageChars(font, catalog);
    const last = lastReport;
    if (
        last &&
        last.inputs.catalog === catalog &&
        last.inputs.docHandle === font.docHandle &&
        last.inputs.docRevision === getRustDocRevision(font.docHandle)
    ) {
        return last.report;
    }
    const inputs = readReportInputs(font, catalog);
    if (
        last &&
        inputs &&
        last.inputs.catalog === catalog &&
        last.inputs.docHandle === inputs.docHandle &&
        last.inputs.metaRevision === inputs.metaRevision &&
        last.inputs.glyphs === inputs.glyphs &&
        last.inputs.drawn === inputs.drawn
    ) {
        last.inputs.docRevision = inputs.docRevision;
        return last.report;
    }
    const report = scanMissingLanguageChars(font, catalog);
    lastReport =
        inputs && sparseCatalogIsSettled(font) ? { inputs, report } : null;
    return report;
}

/**
 * Compute missing characters for all saved target languages in a font, plus
 * whether the font has unresolved onboarding/setup items.
 * Powers the top-level Font menu dot, inner Manage Languages dot, and
 * per-skill sidebar dots.
 */
function scanMissingLanguageChars(
    font: FontLike | null | undefined,
    catalog: LanguagesCatalog | null | undefined
): MissingLanguageReport {
    const empty: MissingLanguageReport = {
        totalChars: 0,
        totalLanguages: 0,
        setupCount: 0,
        needsAttention: false,
        bySkill: { latin: [], cyrillic: [], greek: [], arabic: [] },
        allMissingCodepoints: []
    };
    if (!font || !catalog) return empty;
    const state = readBackLanguagesState(font, catalog);
    const setupCount = countSetupItems(state);
    const saved = parseSavedTargets(
        font.getPluginSetting?.(LANGUAGES_PLUGIN_ID, LANGUAGES_TARGETS_SETTING)
    );
    if (!saved) {
        return {
            ...empty,
            setupCount,
            needsAttention: setupCount > 0
        };
    }

    const fontChars = new Set<string>();
    for (const g of font.glyphs || []) {
        for (const cp of g.codepoints || []) {
            if (typeof cp === 'number' && cp >= 0) {
                fontChars.add(String.fromCodePoint(cp));
            }
        }
    }
    for (const entry of font._listSparseCatalogGlyphs?.() || []) {
        for (const cp of entry.codepoints || []) {
            if (typeof cp === 'number' && cp >= 0) {
                fontChars.add(String.fromCodePoint(cp));
            }
        }
    }

    const byId = new Map<string, LanguageEntry>();
    for (const s of SHIPPED_SKILLS) {
        for (const lang of catalog.langs[s.data]) {
            byId.set(lang.id, lang);
        }
    }

    const allMissingSet = new Set<number>();
    let totalLanguages = 0;
    const bySkill: Record<SkillKey, MissingLanguageItem[]> = {
        latin: [],
        cyrillic: [],
        greek: [],
        arabic: []
    };

    for (const s of SHIPPED_SKILLS) {
        for (const id of saved.targets[s.k]) {
            const lang = byId.get(id);
            if (!lang) continue;
            const missingChars = missingCharsForLanguage(
                lang,
                fontChars,
                saved.level,
                catalog
            );
            if (missingChars.length > 0) {
                const missingCodepoints = missingChars.map(
                    (c) => c.codePointAt(0) ?? 0
                );
                for (const cp of missingCodepoints) {
                    if (cp > 0) allMissingSet.add(cp);
                }
                bySkill[s.k].push({ lang, missingChars, missingCodepoints });
                totalLanguages += 1;
            }
        }
    }

    return {
        totalChars: allMissingSet.size,
        totalLanguages,
        setupCount,
        needsAttention: allMissingSet.size > 0 || setupCount > 0,
        bySkill,
        allMissingCodepoints: [...allMissingSet]
    };
}

export function resolvePairedFigureSets(
    def: FigureSetKey,
    figures: FigureFeatureAnalysis
): Partial<Record<FigureSetKey, string>> {
    const defWidth =
        def === 'tf' || def === 'tosf' ? 'tabular' : 'proportional';
    const defHeight = def === 'osf' || def === 'tosf' ? 'oldstyle' : 'lining';
    const out: Partial<Record<FigureSetKey, string>> = {};
    for (const info of figures.bySuffix.values()) {
        if (!info.suffix) continue;
        const w = info.width ?? (info.sameWidthAs.has('') ? defWidth : null);
        const h = info.height ?? (info.sameHeightAs.has('') ? defHeight : null);
        if (!w || !h) continue;
        const key: FigureSetKey =
            w === 'proportional'
                ? h === 'lining'
                    ? 'lf'
                    : 'osf'
                : h === 'lining'
                  ? 'tf'
                  : 'tosf';
        if (key !== def && out[key] === undefined) {
            out[key] = info.suffix;
        }
    }
    return out;
}

export function guessFigureSet(
    det: FontFigureDetection | null,
    figures?: FigureFeatureAnalysis
): FigureSetKey {
    const defInfo = figures?.bySuffix.get('');
    const tabular =
        defInfo?.width === 'tabular'
            ? true
            : defInfo?.width === 'proportional'
              ? false
              : (det?.tabular ?? false);
    const oldstyle =
        defInfo?.height === 'oldstyle'
            ? true
            : defInfo?.height === 'lining'
              ? false
              : (det?.oldstyle ?? false);
    return tabular ? (oldstyle ? 'tosf' : 'tf') : oldstyle ? 'osf' : 'lf';
}

export function freshLanguagesState(
    inspection: FontInspection
): LanguagesState {
    return {
        skill: 'latin',
        step: 1,
        level: 'everyday',
        compositionOutput:
            inspection.inferredCompositionOutput === 'none'
                ? 'ccmp'
                : inspection.inferredCompositionOutput,
        picks: { latin: [], cyrillic: [], greek: [], arabic: [] },
        choices: {},
        lcg: {
            def: 'lf',
            sets: { lf: false, tf: false, osf: false, tosf: false },
            zero: false,
            fractions: false,
            scripts: false,
            smallcaps: false,
            caps: false
        },
        arabic: Object.fromEntries(
            ARABIC_CONNECTIONS.map((c) => [c.id, false])
        ),
        onboard: {},
        appliedMain: {},
        appliedDef: null,
        readLog: [],
        inspection
    };
}

export function readBackLanguagesState(
    font: FontLike,
    catalog: LanguagesCatalog
): LanguagesState {
    const insp = inspectFont(font);
    const state = freshLanguagesState(insp);
    const log: string[] = [];
    const byId = new Map<string, LanguageEntry>();
    for (const s of SHIPPED_SKILLS) {
        for (const l of catalog.langs[s.data]) byId.set(l.id, l);
    }

    const fontChars = new Set<string>(
        [...insp.codepoints].map((cp) => String.fromCodePoint(cp))
    );

    if (insp.savedTargets) {
        state.level = insp.savedTargets.level;
        for (const s of SHIPPED_SKILLS) {
            state.picks[s.k] = insp.savedTargets.targets[s.k].filter((id) =>
                byId.has(id)
            );
        }
        log.push('Target languages and support level: restored from the font.');
    } else if (insp.glyphNames.size > 0) {
        const cov = (lv: SupportLevel): number =>
            SHIPPED_SKILLS.reduce(
                (n, s) =>
                    n +
                    catalog.langs[s.data].filter((l) =>
                        coversLanguage(l, fontChars, lv, catalog)
                    ).length,
                0
            );
        const covEveryday = cov('everyday');
        const covLetters = cov('letters');
        state.level =
            covLetters === 0 || covEveryday >= 0.8 * covLetters
                ? 'everyday'
                : 'letters';
        let anyCovered = false;
        for (const s of SHIPPED_SKILLS) {
            state.picks[s.k] = catalog.langs[s.data]
                .filter((l) =>
                    coversLanguage(l, fontChars, state.level, catalog)
                )
                .map((l) => l.id);
            if (state.picks[s.k].length > 0) {
                state.onboard[`targets:${s.k}`] = true;
                anyCovered = true;
            }
        }
        if (anyCovered) {
            log.push(
                'No target languages saved yet. Detected covered languages from glyphs — please confirm per writing script.'
            );
        }
    }

    const has = insp.glyphNames;
    const drawn = insp.drawnGlyphs;
    const lcgOn = LCG_SKILLS.some((k) => state.picks[k].length > 0);

    // Numbers — prefer OpenType feature code (`tnum`/`pnum`/`onum`/`lnum`) over
    // glyph-name suffixes so unconventional suffixes (`.tnum`, `.tlf`, etc.) are
    // read accurately and `.tf` is never assumed to be lining without confirmation.
    const figAnalysis = insp.parsedFeatures.figures;
    const defFeatureResolved = figAnalysis.bySuffix.get('')?.resolved ?? null;
    if (figAnalysis.hasFeatureRules) {
        if (defFeatureResolved) {
            state.lcg.def = defFeatureResolved;
            state.appliedDef = defFeatureResolved;
            for (const f of FIGURE_SETS) {
                state.lcg.sets[f.s] =
                    f.s !== defFeatureResolved &&
                    figAnalysis.resolvedByKey[f.s] !== undefined;
            }
            log.push(
                `Default numbers: ${defFeatureResolved} (from OpenType figure features).`
            );
        } else if (
            insp.hints.zero &&
            FIGURE_SETS.some((f) => f.s === insp.hints.zero)
        ) {
            const def = insp.hints.zero as FigureSetKey;
            state.lcg.def = def;
            state.appliedDef = def;
            const paired = resolvePairedFigureSets(def, figAnalysis);
            for (const f of FIGURE_SETS) {
                state.lcg.sets[f.s] =
                    f.s !== def &&
                    (figAnalysis.resolvedByKey[f.s] !== undefined ||
                        paired[f.s] !== undefined);
            }
            log.push(`Default numbers: ${def} (from stand-in hint).`);
        } else if (lcgOn && drawn.has('zero')) {
            // Only mark sets whose BOTH width and height are proven by feature code.
            // Sets linked to default `0–9` with unknown height (e.g. `zero -> zero.tf`
            // in `tnum` with no `onum`/`lnum`) stay unresolved until `0–9` is confirmed.
            for (const f of FIGURE_SETS) {
                state.lcg.sets[f.s] =
                    figAnalysis.resolvedByKey[f.s] !== undefined &&
                    figAnalysis.resolvedByKey[f.s] !== '';
            }
            state.onboard.figures = true;
            state.lcg.def = guessFigureSet(insp.figureDetection, figAnalysis);
            log.push(
                'Numbers: feature code alone does not settle both width and height of default 0–9 — please identify.'
            );
        }
    } else {
        const present = FIGURE_SETS.filter((f) => has.has(`zero.${f.s}`)).map(
            (f) => f.s
        );
        for (const f of FIGURE_SETS) {
            state.lcg.sets[f.s] = present.includes(f.s);
        }
        if (present.length === 3) {
            const def = FIGURE_SETS.find((f) => !present.includes(f.s))!.s;
            state.lcg.def = def;
            state.appliedDef = def;
            log.push(
                `Default numbers: ${def} (the only set without a suffix).`
            );
        } else if (
            insp.hints.zero &&
            FIGURE_SETS.some((f) => f.s === insp.hints.zero)
        ) {
            const def = insp.hints.zero as FigureSetKey;
            state.lcg.def = def;
            state.appliedDef = def;
            log.push(`Default numbers: ${def} (from stand-in hint).`);
        } else if (lcgOn && drawn.has('zero')) {
            state.onboard.figures = true;
            state.lcg.def = guessFigureSet(insp.figureDetection);
            log.push(
                'Numbers: default 0–9 cannot be read from glyph names alone — please identify.'
            );
        }
    }

    const parsed = insp.parsedFeatures;
    state.lcg.zero =
        has.has('zero.zero') ||
        has.has('zero.slash') ||
        (parsed.byTag.zero || []).some((r) => r.src === 'zero');
    state.lcg.fractions =
        has.has('zero.numr') ||
        (parsed.byTag.numr || []).some((r) => r.src === 'zero');
    state.lcg.scripts =
        has.has('zero.sups') ||
        has.has('zerosuperior') ||
        (parsed.byTag.sups || []).some((r) => r.src === 'zero');
    state.lcg.smallcaps =
        [...has].some((n) => n.endsWith('.sc') || n.endsWith('.smcp')) ||
        (parsed.byTag.smcp || []).length > 0;
    state.lcg.caps =
        has.has('hyphen.case') ||
        (parsed.byTag.case || []).some(
            (r) => r.dst.endsWith('.case') || r.dst.endsWith('.cap')
        );
    for (const c of ARABIC_CONNECTIONS) {
        state.arabic[c.id] = has.has(c.glyphs[0]);
    }

    // Shape choices (check canonical `.locl<TAG>` names AND existing `feature locl` rules)
    const optionLoclTags = (opt: PairOption): string[] =>
        opt.alt
            .map((n) => /\.locl([A-Z]{3,4})$/.exec(n)?.[1])
            .filter((t): t is string => Boolean(t));

    for (const s of SHIPPED_SKILLS) {
        const pairs = PAIR_QUESTIONS[s.k] || [];
        for (const q of pairs) {
            const withAlt = q.options.find((o) => {
                if (o.alt.some((n) => has.has(n))) return true;
                const tags = new Set(optionLoclTags(o));
                return parsed.locl.some(
                    (r) =>
                        r.src === q.hint &&
                        tags.has(r.language) &&
                        has.has(r.dst)
                );
            });
            if (withAlt) {
                const mainOpt = q.options.find((o) => o !== withAlt)!;
                state.choices[q.id] = {
                    main: mainOpt.id,
                    alt: true,
                    alts: {},
                    confirmed: true
                };
                state.appliedMain[q.id] = mainOpt.id;
            } else if (insp.hints[q.hint]) {
                state.choices[q.id] = {
                    main: insp.hints[q.hint],
                    alt: false,
                    alts: {},
                    confirmed: true
                };
                state.appliedMain[q.id] = insp.hints[q.hint];
            } else if (drawn.has(q.hint)) {
                state.onboard[q.id] = true;
                state.choices[q.id] = {
                    main: null,
                    alt: false,
                    alts: {},
                    confirmed: false
                };
            }
        }
    }

    // Polish kreska
    const hasPolishLocl =
        has.has('acutecomb.loclPLK') ||
        parsed.locl.some(
            (r) =>
                r.language === 'PLK' &&
                (r.src === 'acutecomb' ||
                    r.src === 'Cacute' ||
                    r.src === 'cacute') &&
                has.has(r.dst)
        );
    state.choices.polish = {
        main: hasPolishLocl ? 'kreska' : 'same',
        alt: null,
        alts: {},
        confirmed: true
    };
    state.appliedMain.polish = state.choices.polish.main!;

    // Greek small caps
    const alphaScComps =
        insp.components['alphatonos.sc'] || insp.components['alphatonos.smcp'];
    const grScMain = alphaScComps
        ? alphaScComps.some((n) => /tonos|acute|oxia/.test(n))
            ? 'keep'
            : 'drop'
        : has.has('tonoscomb.sc') || has.has('tonoscomb.smcp')
          ? 'keep'
          : 'drop';
    state.choices.gr_sc = {
        main: grScMain,
        alt: null,
        alts: {},
        confirmed: true
    };
    state.appliedMain.gr_sc = grScMain;

    // Cyrillic style & tradition
    const cyrStyle = insp.italicAngle !== 0 ? 'italic' : 'upright';
    state.choices.cyr_style = {
        main: cyrStyle,
        alt: null,
        alts: {},
        confirmed: true
    };
    state.appliedMain.cyr_style = cyrStyle;

    const loclTags = new Set<string>();
    for (const n of has) {
        const match = /-cy\.locl([A-Z]{3})$/.exec(n);
        if (match) loclTags.add(match[1]);
    }
    for (const r of parsed.locl) {
        if ((r.script === 'cyrl' || r.src.includes('-cy')) && has.has(r.dst)) {
            loclTags.add(r.language);
        }
    }
    const tradKeys = Object.keys(CYRILLIC_TRADS) as CyrillicTradKey[];
    const tradAlts: Partial<Record<CyrillicTradKey, boolean>> = {};
    for (const t of tradKeys) {
        tradAlts[t] = loclTags.has(CYRILLIC_TRADS[t].tag);
    }
    const candidates = tradKeys.filter(
        (t) => !loclTags.has(CYRILLIC_TRADS[t].tag)
    );
    if (candidates.length === 1) {
        state.choices.cyr_trad = {
            main: candidates[0],
            alt: null,
            alts: tradAlts,
            confirmed: true
        };
        state.appliedMain.cyr_trad = candidates[0];
    } else if (insp.hints['be-cy']) {
        state.choices.cyr_trad = {
            main: insp.hints['be-cy'],
            alt: null,
            alts: tradAlts,
            confirmed: true
        };
        state.appliedMain.cyr_trad = insp.hints['be-cy'];
    } else if (drawn.has('be-cy') && state.picks.cyrillic.length > 0) {
        state.onboard.cyr_trad = true;
        state.choices.cyr_trad = {
            main: null,
            alt: null,
            alts: tradAlts,
            confirmed: false
        };
    }

    const firstUsed = SHIPPED_SKILLS.find((s) => state.picks[s.k].length > 0);
    if (firstUsed) state.skill = firstUsed.k;

    state.readLog = log;
    return state;
}

export function isSkillUsed(state: LanguagesState, k: SkillKey): boolean {
    return state.picks[k].length > 0;
}

export function isPairQuestionRelevant(
    state: LanguagesState,
    k: SkillKey,
    q: PairQuestionDef,
    catalog: LanguagesCatalog
): boolean {
    if (state.onboard[q.id]) return true;
    if (state.inspection.drawnGlyphs.has(q.hint)) return true;
    if (q.needs?.length) {
        return state.picks[k].some((id) => q.needs!.includes(id));
    }
    if (q.chars?.length) {
        const a = analyzeSkillChars(state, k, catalog);
        return q.chars.some(
            (ch) => a.draw.has(ch) || a.built.has(ch) || a.marks.has(ch)
        );
    }
    return true;
}

export function isLcgUsed(state: LanguagesState): boolean {
    return LCG_SKILLS.some((k) => state.picks[k].length > 0);
}

export function analyzeSkillChars(
    state: LanguagesState,
    k: SkillKey,
    catalog: LanguagesCatalog
): {
    draw: Set<string>;
    marks: Set<string>;
    built: Set<string>;
    lowercase: string[];
    joining: number;
} {
    const byId = new Map<string, LanguageEntry>();
    for (const l of catalog.langs[SKILL_BY_KEY[k].data]) byId.set(l.id, l);
    const draw = new Set<string>();
    const marks = new Set<string>();
    const built = new Set<string>();
    const lowercase = new Set<string>();

    for (const id of state.picks[k]) {
        const lang = byId.get(id);
        if (!lang) continue;
        for (const ch of languageChars(lang, state.level, catalog)) {
            if (/\p{M}/u.test(ch)) {
                marks.add(ch);
                continue;
            }
            const nfd = ch.normalize('NFD');
            if (
                nfd.length > 1 &&
                [...nfd.slice(1)].every((x) => /\p{M}/u.test(x))
            ) {
                built.add(ch);
                draw.add(nfd[0]);
                for (const m of nfd.slice(1)) marks.add(m);
            } else {
                draw.add(ch);
                if (/\p{Ll}/u.test(ch)) lowercase.add(ch);
            }
        }
    }

    const arabicLetterCount =
        k === 'arabic'
            ? [...draw].filter(
                  (ch) => /\p{Script=Arabic}/u.test(ch) && /\p{L}/u.test(ch)
              ).length
            : 0;
    const joining = Math.round(arabicLetterCount * 2.2);
    return { draw, marks, built, lowercase: [...lowercase], joining };
}

export function supportedLanguagesForSkill(
    state: LanguagesState,
    k: SkillKey,
    catalog: LanguagesCatalog
): string[] {
    if (!isSkillUsed(state, k)) return [];
    const a = analyzeSkillChars(state, k, catalog);
    const have = new Set<string>([...a.draw, ...a.marks, ...a.built]);
    return catalog.langs[SKILL_BY_KEY[k].data]
        .filter((l) => coversLanguage(l, have, state.level, catalog))
        .map((l) => l.id);
}

export interface LanguagesPlan {
    requiredCodepoints: number[];
    extraGlyphNames: string[];
    renames: Map<string, string>;
    drawCount: number;
    builtCount: number;
    newCodepointCount: number;
    newExtraGlyphCount: number;
    supportedCount: number;
    pickedCount: number;
    totalSpeakers: number;
    features: string[];
    changes: Array<{ title: string; lines: string[] }>;
    alts: Array<{ why: string; names: string[] }>;
    extras: Array<{ label: string; count: number }>;
    nextHints: Record<string, string>;
}

export function computeLanguagesPlan(
    state: LanguagesState,
    catalog: LanguagesCatalog
): LanguagesPlan {
    const requiredCodepoints = new Set<number>();
    const extraGlyphNames = new Set<string>();
    const renames = new Map<string, string>();
    const features = new Set<string>();
    const changes: Array<{ title: string; lines: string[] }> = [];
    const alts: Array<{ why: string; names: string[] }> = [];
    const extras: Array<{ label: string; count: number }> = [];
    const nextHints: Record<string, string> = { ...state.inspection.hints };

    const allDraw = new Set<string>();
    const allMarks = new Set<string>();
    const allBuilt = new Set<string>();
    let totalJoining = 0;
    let supportedCount = 0;
    let pickedCount = 0;
    let totalSpeakers = 0;

    const byId = new Map<string, LanguageEntry>();
    for (const s of SHIPPED_SKILLS) {
        for (const l of catalog.langs[s.data]) byId.set(l.id, l);
    }

    for (const s of SHIPPED_SKILLS) {
        const k = s.k;
        if (!isSkillUsed(state, k)) continue;
        pickedCount += state.picks[k].length;
        const a = analyzeSkillChars(state, k, catalog);
        const sup = supportedLanguagesForSkill(state, k, catalog);
        supportedCount += sup.length;
        for (const id of sup) {
            totalSpeakers += byId.get(id)?.pop || 0;
        }

        for (const ch of a.draw) allDraw.add(ch);
        for (const ch of a.marks) allMarks.add(ch);
        for (const ch of a.built) allBuilt.add(ch);
        totalJoining += a.joining;

        for (const ch of [...a.draw, ...a.marks, ...a.built]) {
            const cp = ch.codePointAt(0);
            if (cp !== undefined) requiredCodepoints.add(cp);
        }

        if (state.compositionOutput === 'ccmp' && a.built.size > 0) {
            features.add('ccmp');
        }
        if (k === 'arabic') {
            for (const tag of ['isol', 'init', 'medi', 'fina', 'rlig']) {
                features.add(tag);
            }
        }

        // Pair shape choices
        for (const q of PAIR_QUESTIONS[k] || []) {
            const c = state.choices[q.id];
            if (!c?.main) continue;
            if (c.alt) {
                const other = q.options.find((o) => o.id !== c.main);
                if (other) {
                    for (const name of other.alt) extraGlyphNames.add(name);
                    alts.push({
                        why: `${q.title}: ${other.label}`,
                        names: [...other.alt]
                    });
                    features.add('locl');
                }
                delete nextHints[q.hint];
            } else {
                nextHints[q.hint] = c.main;
            }
            const before = state.appliedMain[q.id];
            if (before && before !== c.main && !state.onboard[q.id]) {
                const oldO = q.options.find((o) => o.id === before);
                const newO = q.options.find((o) => o.id === c.main);
                if (oldO && newO) {
                    changes.push({
                        title: `${q.title}: main shape is now ${newO.label}`,
                        lines: [
                            `Current main glyph (${oldO.label}) moves to ${oldO.alt.join(', ')}.`,
                            `${newO.alt.join(', ')} (${newO.label}) becomes the main glyph.`,
                            'Drawings, spacing, and kerning move with the glyphs.'
                        ]
                    });
                    if (
                        state.inspection.glyphNames.has(q.hint) &&
                        oldO.alt[0] &&
                        !state.inspection.glyphNames.has(oldO.alt[0])
                    ) {
                        renames.set(q.hint, oldO.alt[0]);
                    }
                }
            }
        }

        if (k === 'latin' && state.choices.polish?.main === 'kreska') {
            extraGlyphNames.add('acutecomb.loclPLK');
            alts.push({
                why: 'Polish accent (kreska)',
                names: ['acutecomb.loclPLK']
            });
            features.add('locl');
        }

        if (k === 'cyrillic') {
            const style =
                state.choices.cyr_style?.main === 'italic'
                    ? 'italic'
                    : 'upright';
            const trad = (state.choices.cyr_trad?.main ||
                'east_slavic') as CyrillicTradKey;
            const altsMap = state.choices.cyr_trad?.alts || {};
            let altCount = 0;
            for (const t of Object.keys(CYRILLIC_TRADS) as CyrillicTradKey[]) {
                if (t !== trad && altsMap[t]) {
                    const names = cyrillicAltGlyphs(t, trad, style);
                    for (const n of names) extraGlyphNames.add(n);
                    alts.push({
                        why: `${CYRILLIC_TRADS[t].label} (${style})`,
                        names
                    });
                    features.add('locl');
                    altCount++;
                }
            }
            if (altCount < 3) nextHints['be-cy'] = trad;
            else delete nextHints['be-cy'];
        }

        if (
            k === 'greek' &&
            state.lcg.smallcaps &&
            state.choices.gr_sc?.main === 'keep'
        ) {
            extraGlyphNames.add('tonoscomb.sc');
        }
    }

    // Shared LCG extras
    if (isLcgUsed(state)) {
        const L = state.lcg;
        const extraFigSets = FIGURE_SETS.filter(
            (f) => f.s !== L.def && L.sets[f.s]
        );
        // If existing feature code paired a suffixed set (e.g. `.tf` or `.tnum`)
        // with default `0–9` and confirming `0–9` resolved it to a different
        // canonical suffix (e.g. `.tosf`), rename those digits instead of duplicating.
        const pairedByDef = !state.onboard.figures
            ? resolvePairedFigureSets(
                  L.def,
                  state.inspection.parsedFeatures.figures
              )
            : {};
        for (const f of extraFigSets) {
            const existingSuffix = pairedByDef[f.s];
            const canonicalSuffix = `.${f.s}`;
            if (existingSuffix && existingSuffix !== canonicalSuffix) {
                for (const d of DIGITS) {
                    const from = `${d}${existingSuffix}`;
                    const to = `${d}${canonicalSuffix}`;
                    if (
                        state.inspection.glyphNames.has(from) &&
                        !state.inspection.glyphNames.has(to)
                    ) {
                        renames.set(from, to);
                    }
                }
                changes.push({
                    title: `${f.label} numbers: ${existingSuffix} → ${canonicalSuffix}`,
                    lines: [
                        `Renamed zero${existingSuffix} … nine${existingSuffix} to zero${canonicalSuffix} … nine${canonicalSuffix} to match your default 0–9.`
                    ]
                });
            } else {
                for (const d of DIGITS) extraGlyphNames.add(`${d}.${f.s}`);
            }
            extras.push({ label: `${f.label} numbers`, count: 10 });
        }
        if (extraFigSets.length > 0) {
            for (const tag of ['lnum', 'onum', 'pnum', 'tnum']) {
                features.add(tag);
            }
        }
        if (extraFigSets.length < 3 && !state.onboard.figures) {
            nextHints.zero = L.def;
        } else {
            delete nextHints.zero;
        }
        if (L.zero) {
            extraGlyphNames.add('zero.zero');
            extras.push({ label: 'Slashed zero', count: 1 });
            features.add('zero');
        }
        if (L.fractions) {
            for (const d of DIGITS) {
                extraGlyphNames.add(`${d}.numr`);
                extraGlyphNames.add(`${d}.dnom`);
            }
            extraGlyphNames.add('fraction');
            extras.push({ label: 'Fraction numbers', count: 21 });
            for (const tag of ['frac', 'numr', 'dnom']) features.add(tag);
        }
        if (L.scripts) {
            for (const d of DIGITS) {
                extraGlyphNames.add(`${d}.sups`);
                extraGlyphNames.add(`${d}.subs`);
            }
            extras.push({
                label: 'Superscript & subscript numbers',
                count: 20
            });
            for (const tag of ['sups', 'subs', 'sinf']) features.add(tag);
        }
        if (L.smallcaps) {
            let scCount = 0;
            for (const k of LCG_SKILLS) {
                if (!isSkillUsed(state, k)) continue;
                scCount += analyzeSkillChars(state, k, catalog).lowercase
                    .length;
            }
            extras.push({
                label: 'Small caps (plain letters)',
                count: scCount
            });
            features.add('smcp');
            features.add('c2sc');
        }
        if (L.caps) {
            const capPunct = [
                'hyphen.case',
                'parenleft.case',
                'parenright.case',
                'bracketleft.case',
                'bracketright.case',
                'guillemetleft.case',
                'guillemetright.case'
            ];
            for (const n of capPunct) extraGlyphNames.add(n);
            extras.push({
                label: 'Capital punctuation',
                count: capPunct.length
            });
            features.add('case');
        }

        if (
            state.appliedDef &&
            !state.onboard.figures &&
            L.def !== state.appliedDef
        ) {
            const oldLabel =
                FIGURE_SETS.find((f) => f.s === state.appliedDef)?.label ||
                state.appliedDef;
            const newLabel =
                FIGURE_SETS.find((f) => f.s === L.def)?.label || L.def;
            changes.push({
                title: `Default numbers: ${oldLabel} → ${newLabel}`,
                lines: [
                    `Your current 0–9 are renamed to zero.${state.appliedDef} … nine.${state.appliedDef}.`,
                    `zero.${L.def} … nine.${L.def} become the default 0–9.`,
                    'Drawings, spacing, and kerning move with the glyphs.'
                ]
            });
            for (const d of DIGITS) {
                const target = `${d}.${state.appliedDef}`;
                if (
                    state.inspection.glyphNames.has(d) &&
                    !state.inspection.glyphNames.has(target)
                ) {
                    renames.set(d, target);
                }
            }
        }
    }

    if (isSkillUsed(state, 'arabic')) {
        for (const c of ARABIC_CONNECTIONS) {
            if (state.arabic[c.id]) {
                for (const n of c.glyphs) extraGlyphNames.add(n);
                extras.push({
                    label: `Arabic: ${c.title}`,
                    count: c.glyphs.length
                });
                features.add('calt');
            }
        }
    }

    const drawCount =
        allDraw.size +
        allMarks.size +
        alts.reduce((n, x) => n + x.names.length, 0) +
        extras.reduce((n, x) => n + x.count, 0);
    const builtCount = allBuilt.size + totalJoining;

    const newCodepointCount = [...requiredCodepoints].filter(
        (cp) => !state.inspection.codepoints.has(cp)
    ).length;
    const newExtraGlyphCount = [...extraGlyphNames].filter(
        (n) => !state.inspection.glyphNames.has(n)
    ).length;

    return {
        requiredCodepoints: [...requiredCodepoints],
        extraGlyphNames: [...extraGlyphNames],
        renames,
        drawCount,
        builtCount,
        newCodepointCount,
        newExtraGlyphCount,
        supportedCount,
        pickedCount,
        totalSpeakers,
        features: [...features],
        changes,
        alts,
        extras,
        nextHints
    };
}
