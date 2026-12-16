/**
 * Manage Languages dialog: language selection, regional letter shapes,
 * shared LCG / Arabic extras, missing-character notifications, and
 * composition-output choice in Review changes.
 */

import type { Font } from './babelfont-model';
import { openConvertToCounterpunchDialog } from './convert-to-counterpunch-dialog';
import { glyphDataIndex } from './glyph-data';
import { normalizeAffineTransform } from './glyph-path-geometry';
import { Logger } from './logger';
import { applyCompositionPlan } from './skills/composition-applicator';
import {
    planGlyphAdditions,
    type CompositionOutput,
    type CompositionPlan,
    type GlyphRecord
} from './skills/composition-planner';
import { managedInputs } from './skills/managed-features';
import {
    getCachedLanguagesCatalog,
    loadLanguagesCatalog,
    loadLanguagesPreviews,
    type LanguageEntry,
    type LanguagesCatalog,
    type LanguagesPreviews
} from './skills/languages-data';
import {
    ARABIC_CONNECTIONS,
    CCMP_PLUGIN_ID,
    COMPOSITION_OUTPUT_SETTING,
    CYRILLIC_TRADS,
    CYRILLIC_TRAD_OF,
    FIGURE_SETS,
    LANGUAGES_HINTS_SETTING,
    LANGUAGES_PLUGIN_ID,
    LANGUAGES_TARGETS_SETTING,
    LCG_BASE_ID,
    LCG_SKILLS,
    PAIR_QUESTIONS,
    SHIPPED_SKILLS,
    SKILL_BY_KEY,
    SUPPORT_LEVELS,
    analyzeSkillChars,
    computeLanguagesPlan,
    computeMissingLanguageChars,
    guessFigureSet,
    isLcgUsed,
    isPairQuestionRelevant,
    isSkillUsed,
    levelTokens,
    missingCharsForLanguage,
    readBackLanguagesState,
    resolvePairedFigureSets,
    supportedLanguagesForSkill,
    type ChoiceState,
    type CyrillicTradKey,
    type FigureSetKey,
    type LanguagesState,
    type MissingLanguageReport,
    type PairQuestionDef,
    type SkillKey,
    type SupportLevel
} from './skills/languages-model';
import { skillManager } from './skills/skill-manager';
import { escapeHtml } from './ui/escape-html';
import { bindModalEscape, type ModalEscapeBinding } from './ui/modal-escape';

const console = new Logger('ManageLanguages');

type NotificationListener = (report: MissingLanguageReport) => void;
const notificationListeners = new Set<NotificationListener>();
let latestReport: MissingLanguageReport = {
    totalChars: 0,
    totalLanguages: 0,
    setupCount: 0,
    needsAttention: false,
    bySkill: { latin: [], cyrillic: [], greek: [], arabic: [] },
    allMissingCodepoints: []
};

export function getMissingLanguageReport(): MissingLanguageReport {
    return latestReport;
}

export function onMissingLanguageReport(
    listener: NotificationListener
): () => void {
    notificationListeners.add(listener);
    listener(latestReport);
    return () => notificationListeners.delete(listener);
}

export async function refreshLanguageNotifications(): Promise<MissingLanguageReport> {
    const font = window.currentFontModel;
    if (!font) {
        latestReport = {
            totalChars: 0,
            totalLanguages: 0,
            setupCount: 0,
            needsAttention: false,
            bySkill: { latin: [], cyrillic: [], greek: [], arabic: [] },
            allMissingCodepoints: []
        };
        for (const fn of notificationListeners) fn(latestReport);
        return latestReport;
    }
    let catalog = getCachedLanguagesCatalog();
    if (!catalog) {
        try {
            catalog = await loadLanguagesCatalog();
        } catch (error) {
            console.warn(
                'Could not load languages catalog for notifications',
                error
            );
            return latestReport;
        }
    }
    latestReport = computeMissingLanguageChars(font, catalog);
    for (const fn of notificationListeners) fn(latestReport);
    return latestReport;
}

function fmtPop(n: number): string {
    return n >= 1e9
        ? `${(n / 1e9).toFixed(1)}B`
        : n >= 1e6
          ? `${(n / 1e6).toFixed(n >= 1e7 ? 0 : 1)}M`
          : n >= 1e3
            ? `${Math.round(n / 1e3)}k`
            : n
              ? String(n)
              : '—';
}

function fmtList(items: string[]): string {
    return items.length < 2
        ? items.join('')
        : `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`;
}

type Affine6 = [number, number, number, number, number, number];

function mulAffine(a: Affine6, b: Affine6): Affine6 {
    return [
        a[0] * b[0] + a[2] * b[1],
        a[1] * b[0] + a[3] * b[1],
        a[0] * b[2] + a[2] * b[3],
        a[1] * b[2] + a[3] * b[3],
        a[0] * b[4] + a[2] * b[5] + a[4],
        a[1] * b[4] + a[3] * b[5] + a[5]
    ];
}

function applyAffine(m: Affine6, x: number, y: number): [number, number] {
    return [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];
}

function contourToSvgPath(
    nodes: ReadonlyArray<{ x: number; y: number; nodetype?: string }>,
    m: Affine6
): string {
    const n = nodes.length;
    if (n < 2) return '';
    // Rotate so we start on an on-curve node (if any).
    let startIdx = 0;
    for (let i = 0; i < n; i++) {
        if (nodes[i].nodetype !== 'OffCurve') {
            startIdx = i;
            break;
        }
    }
    const ordered = [...nodes.slice(startIdx), ...nodes.slice(0, startIdx)];
    const [sx, sy] = applyAffine(m, ordered[0].x, ordered[0].y);
    const cmds: string[] = [`M${Math.round(sx)} ${Math.round(sy)}`];
    let i = 1;
    while (i <= n) {
        const cur = ordered[i % n];
        if (cur.nodetype !== 'OffCurve') {
            const [x, y] = applyAffine(m, cur.x, cur.y);
            cmds.push(`L${Math.round(x)} ${Math.round(y)}`);
            i++;
        } else {
            const off: Array<[number, number]> = [];
            while (i <= n && ordered[i % n].nodetype === 'OffCurve') {
                const pt = ordered[i % n];
                off.push(applyAffine(m, pt.x, pt.y));
                i++;
            }
            const endNode = ordered[i % n];
            const [ex, ey] = applyAffine(m, endNode.x, endNode.y);
            if (off.length === 2) {
                cmds.push(
                    `C${Math.round(off[0][0])} ${Math.round(off[0][1])} ${Math.round(off[1][0])} ${Math.round(off[1][1])} ${Math.round(ex)} ${Math.round(ey)}`
                );
            } else if (off.length === 1) {
                cmds.push(
                    `Q${Math.round(off[0][0])} ${Math.round(off[0][1])} ${Math.round(ex)} ${Math.round(ey)}`
                );
            } else {
                cmds.push(`L${Math.round(ex)} ${Math.round(ey)}`);
            }
            i++;
        }
    }
    cmds.push('Z');
    return cmds.join(' ');
}

function extractGlyphSvg(
    font: Font,
    glyphName: string,
    m: Affine6 = [1, 0, 0, 1, 0, 0],
    depth = 0
): { width: number; d: string } | null {
    if (depth > 6) return null;
    const glyph = font.findGlyph(glyphName);
    const drawing = glyph?.drawings?.[0];
    if (!drawing) return null;
    const parts: string[] = [];
    for (const path of drawing.paths || []) {
        if (path.nodes?.length) {
            const d = contourToSvgPath(path.nodes, m);
            if (d) parts.push(d);
        }
    }
    for (const comp of drawing.components || []) {
        if (!comp.reference) continue;
        const raw = normalizeAffineTransform(comp.transform);
        const childM = mulAffine(m, raw);
        const child = extractGlyphSvg(font, comp.reference, childM, depth + 1);
        if (child?.d) parts.push(child.d);
    }
    return {
        width: typeof drawing.width === 'number' ? drawing.width : 600,
        d: parts.join(' ')
    };
}

function renderFontGlyphsSvg(
    font: Font | null | undefined,
    glyphNames: readonly string[],
    height = 52,
    boxes = false
): string {
    if (!font) return '';
    const upm = font.upm || 1000;
    const scale = 1000 / upm;
    let x = 0;
    let paths = '';
    let frames = '';
    for (const name of glyphNames) {
        const g = extractGlyphSvg(font, name);
        if (!g) continue;
        const w = Math.max(120, Math.round(g.width * scale));
        if (boxes) {
            frames += `<rect x="${x + 15}" y="-760" width="${Math.max(10, w - 30)}" height="950" rx="28" fill="none" stroke="currentColor" opacity=".22" stroke-dasharray="32 24" stroke-width="14"/>`;
        }
        if (g.d) {
            paths += `<g transform="translate(${x},0) scale(${scale},${-scale})"><path class="gf" d="${g.d}"/></g>`;
        }
        x += w + 40;
    }
    if (!paths) return '';
    const totalW = Math.max(x - 40, 200);
    const pxW = Math.max(24, Math.round((totalW / 1200) * height));
    return `<svg class="ml-glyph-svg" width="${pxW}" height="${height}" viewBox="-30 -920 ${totalW + 60} 1200">${frames}<line x1="-20" y1="0" x2="${totalW + 20}" y2="0" stroke="currentColor" opacity=".18" stroke-width="14"/>${paths}</svg>`;
}

function findKnownGlyphNameByCodepoint(
    font: Font,
    codepoint: number
): string | undefined {
    for (const g of font.glyphs || []) {
        if ((g.codepoints || []).includes(codepoint)) {
            return g.name;
        }
    }
    const data = glyphDataIndex.getGlyphDataForUnicode([codepoint]);
    return (
        data?.glyph_name ||
        `uni${codepoint.toString(16).toUpperCase().padStart(4, '0')}`
    );
}

async function buildCompositionPlanForLanguages(
    font: Font,
    codepoints: readonly number[],
    extraGlyphNames: readonly string[],
    output: CompositionOutput
): Promise<CompositionPlan | null> {
    await glyphDataIndex.ensureReady();
    const existingNames = new Set((font.glyphs || []).map((g) => g.name));
    const existingCps = new Set<number>();
    for (const g of font.glyphs || []) {
        for (const cp of g.codepoints || []) existingCps.add(cp);
    }

    const records: GlyphRecord[] = [];
    for (const cp of codepoints) {
        if (existingCps.has(cp)) continue;
        const data = glyphDataIndex.getGlyphDataForUnicode([cp]);
        const name =
            data?.glyph_name ||
            (cp <= 0xffff
                ? `uni${cp.toString(16).toUpperCase().padStart(4, '0')}`
                : `u${cp.toString(16).toUpperCase()}`);
        if (existingNames.has(name)) continue;
        existingNames.add(name);
        const gc = data?.general_category || 'Lo';
        records.push({
            codepoint: cp,
            glyph_name: name,
            general_category: gc,
            category: gc.startsWith('M') ? 'Mark' : 'Base'
        });
    }
    for (const name of extraGlyphNames) {
        if (!name || existingNames.has(name)) continue;
        existingNames.add(name);
        const isMark = /comb\b/.test(name);
        records.push({
            glyph_name: name,
            general_category: isMark ? 'Mn' : 'Lo',
            category: isMark ? 'Mark' : 'Base'
        });
    }

    if (!records.length) return null;

    return planGlyphAdditions(
        records,
        output,
        {
            glyphNameForCodepoint: (cp) =>
                findKnownGlyphNameByCodepoint(font, cp),
            hasGlyph: (name) =>
                Boolean(
                    font._hasKnownGlyphName
                        ? font._hasKnownGlyphName(name)
                        : font.findGlyph(name)
                ),
            stations: (font.stations || []).map((station) => ({
                id: station.id,
                metrics: {
                    xheight: station.metrics?.XHeight ?? 500,
                    capheight: station.metrics?.CapHeight ?? 700,
                    ascender: station.metrics?.Ascender ?? 800,
                    descender: station.metrics?.Descender ?? -200,
                    upm: font.upm ?? 1000,
                    italic_angle: station.metrics?.ItalicAngle ?? 0
                }
            })),
            glyphNames: () =>
                font._allKnownGlyphNames
                    ? [...font._allKnownGlyphNames()]
                    : (font.glyphs || []).map((glyph) => glyph.name)
        },
        skillManager,
        managedInputs(font.features, 'space.counterpunch.ccmp', 'decomposition')
    );
}

async function addCodepointsAndNamesToFont(
    font: Font,
    codepoints: readonly number[],
    extraGlyphNames: readonly string[],
    output: CompositionOutput,
    label: string
): Promise<number> {
    const plan = await buildCompositionPlanForLanguages(
        font,
        codepoints,
        extraGlyphNames,
        output
    );
    if (!plan) return 0;
    applyCompositionPlan(font, plan, label);
    return plan.create.length;
}

export class ManageLanguagesDialog {
    private readonly modal = document.getElementById('manage-languages-modal');
    private readonly content = document.getElementById(
        'manage-languages-modal-content'
    );
    private escapeBinding: ModalEscapeBinding | null = null;
    private catalog: LanguagesCatalog | null = null;
    private previews: LanguagesPreviews | null = null;
    private state: LanguagesState | null = null;
    private byId = new Map<string, LanguageEntry>();
    private search = '';
    private skillSearch = '';
    private usedOnly = false;
    private region: Record<SkillKey, string> = {
        latin: 'all',
        cyrillic: 'all',
        greek: 'all',
        arabic: 'all'
    };
    private shown: Record<string, number> = {};
    private reviewOpen = false;
    private reviewPreview: {
        drawNew: number;
        builtNew: number;
        totalNew: number;
    } | null = null;
    private reviewPreviewSeq = 0;
    private isApplying = false;

    constructor() {
        this.bindChrome();
    }

    private bindChrome(): void {
        const closeBtn = document.getElementById(
            'manage-languages-modal-close-btn'
        );
        closeBtn?.addEventListener('click', () => this.close());
        this.modal?.addEventListener('click', (event) => {
            if (event.target === this.modal) this.close();
        });
        this.content?.addEventListener('click', (event) =>
            this.onContentClick(event)
        );
        this.content?.addEventListener('change', (event) =>
            this.onContentChange(event)
        );
        this.content?.addEventListener('input', (event) =>
            this.onContentInput(event)
        );
    }

    isOpen(): boolean {
        return !!this.modal && this.modal.style.display === 'flex';
    }

    async open(): Promise<void> {
        const font = window.currentFontModel;
        if (!this.modal || !this.content || !font) return;

        this.modal.style.display = 'flex';
        this.content.innerHTML =
            '<div style="padding:24px;color:var(--text-secondary)">Loading language catalog…</div>';
        if (!this.escapeBinding) {
            this.escapeBinding = bindModalEscape(
                () => {
                    if (this.reviewOpen) {
                        this.reviewOpen = false;
                        this.render();
                    } else {
                        this.close();
                    }
                },
                { isOpen: () => this.isOpen() }
            );
        }

        try {
            const [catalog, previews] = await Promise.all([
                loadLanguagesCatalog(),
                loadLanguagesPreviews()
            ]);
            this.catalog = catalog;
            this.previews = previews;
            this.byId.clear();
            for (const s of SHIPPED_SKILLS) {
                for (const l of catalog.langs[s.data]) {
                    this.byId.set(l.id, l);
                }
            }
            this.state = readBackLanguagesState(font, catalog);
            this.search = '';
            this.skillSearch = '';
            this.reviewOpen = false;
            this.render();
        } catch (error) {
            console.error('Could not open Manage Languages dialog', error);
            this.content.innerHTML =
                '<div style="padding:24px;color:var(--accent-red)">Could not load language data.</div>';
        }
    }

    close(): void {
        if (!this.modal) return;
        this.modal.style.display = 'none';
        this.reviewOpen = false;
        this.reviewPreview = null;
        this.reviewPreviewSeq++;
        this.escapeBinding?.release();
        this.escapeBinding = null;
    }

    private async refreshReviewPreview(): Promise<void> {
        const font = window.currentFontModel;
        if (!font || !this.state || !this.catalog) return;
        const seq = ++this.reviewPreviewSeq;
        this.reviewPreview = null;
        this.render();
        try {
            const plan = computeLanguagesPlan(this.state, this.catalog);
            const compPlan = await buildCompositionPlanForLanguages(
                font,
                plan.requiredCodepoints,
                plan.extraGlyphNames,
                this.state.compositionOutput
            );
            if (seq !== this.reviewPreviewSeq || !this.reviewOpen) return;
            if (!compPlan) {
                this.reviewPreview = { drawNew: 0, builtNew: 0, totalNew: 0 };
            } else {
                const builtSet = new Set<string>([
                    ...compPlan.composites.map((c) => c.name),
                    ...compPlan.ccmpAdd
                ]);
                const builtNew = compPlan.create.filter((g) =>
                    builtSet.has(g.name)
                ).length;
                const totalNew = compPlan.create.length;
                this.reviewPreview = {
                    drawNew: totalNew - builtNew,
                    builtNew,
                    totalNew
                };
            }
            this.render();
        } catch (error) {
            console.warn('Could not compute exact review preview', error);
        }
    }

    private svg(keys: readonly string[], height = 44, boxes = false): string {
        const glyphs = this.previews?.glyphs || {};
        let x = 0;
        let paths = '';
        let frames = '';
        for (const key of keys) {
            const g = glyphs[key];
            if (!g) continue;
            if (boxes) {
                frames += `<rect x="${x + 15}" y="-760" width="${Math.max(10, g.w - 30)}" height="950" rx="28" fill="none" stroke="currentColor" opacity=".22" stroke-dasharray="32 24" stroke-width="14"/>`;
            }
            paths += `<g transform="translate(${x},0)"><path class="gf" d="${g.d}"/></g>`;
            x += g.w + 40;
        }
        const totalW = Math.max(x - 40, 200);
        const w = Math.max(20, Math.round((totalW / 1200) * height));
        return `<svg class="ml-glyph-svg" width="${w}" height="${height}" viewBox="-30 -920 ${totalW + 60} 1200">${frames}<line x1="-20" y1="0" x2="${totalW + 20}" y2="0" stroke="currentColor" opacity=".18" stroke-width="14"/>${paths}</svg>`;
    }

    private ch(id: string): ChoiceState {
        if (!this.state) {
            return { main: null, alt: null, alts: {}, confirmed: false };
        }
        return (this.state.choices[id] ||= {
            main: null,
            alt: null,
            alts: {},
            confirmed: false
        });
    }

    private onboardItems(): Array<{
        k: SkillKey;
        id: string;
        step: 1 | 2 | 3;
    }> {
        const st = this.state;
        if (!st) return [];
        const items: Array<{ k: SkillKey; id: string; step: 1 | 2 | 3 }> = [];
        for (const s of SHIPPED_SKILLS) {
            if (st.onboard[`targets:${s.k}`]) {
                items.push({ k: s.k, id: `targets:${s.k}`, step: 1 });
            }
            if (!isSkillUsed(st, s.k)) continue;
            for (const q of PAIR_QUESTIONS[s.k] || []) {
                if (st.onboard[q.id]) items.push({ k: s.k, id: q.id, step: 2 });
            }
            if (s.k === 'cyrillic' && st.onboard.cyr_trad) {
                items.push({ k: 'cyrillic', id: 'cyr_trad', step: 2 });
            }
        }
        if (st.onboard.figures && isLcgUsed(st)) {
            const owner = LCG_SKILLS.find((k) => isSkillUsed(st, k)) || 'latin';
            items.push({ k: owner, id: 'figures', step: 3 });
        }
        return items;
    }

    private onboardCountForSkill(k: SkillKey): number {
        const st = this.state;
        if (!st) return 0;
        let count = this.onboardItems().filter((it) => it.k === k).length;
        // Show the badge on every used LCG skill when shared Numbers still need identifying.
        if (
            st.onboard.figures &&
            SKILL_BY_KEY[k].inherits.includes(LCG_BASE_ID) &&
            isSkillUsed(st, k) &&
            !this.onboardItems().some((it) => it.k === k && it.id === 'figures')
        ) {
            count++;
        }
        return count;
    }

    private renderSetupBanner(): string {
        const st = this.state;
        if (!st || st.inspection.glyphNames.size === 0) return '';
        const items = this.onboardItems();
        const logItems = st.readLog
            .map((l) => `<li>${escapeHtml(l)}</li>`)
            .join('');
        return `<div class="ml-setup-banner ${items.length ? '' : 'done'}">
            <div style="display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap">
                <div>
                    <div style="font-weight:600">${escapeHtml(st.inspection.name)} <span style="font-weight:400;color:var(--text-muted)">· ${st.inspection.glyphNames.size} glyphs</span></div>
                    <div style="color:var(--text-secondary);margin-top:2px">
                        ${items.length ? `Counterpunch read everything it could from the glyphs. <strong style="color:var(--text-primary)">${items.length} item${items.length === 1 ? '' : 's'} need${items.length === 1 ? 's' : ''}</strong> confirmation — follow the orange badges below.` : 'Set up. Shapes and extras are read from the glyphs; only your target languages and composite mode are saved in the font.'}
                    </div>
                </div>
                ${items.length ? `<span class="ml-pill ml-pill-warn">${items.length} to confirm</span>` : '<span class="ml-pill ml-pill-ok">Set up ✓</span>'}
            </div>
            ${logItems ? `<details style="margin-top:6px;font-size:11.5px;color:var(--text-muted)"><summary style="cursor:pointer">What Counterpunch read from the font</summary><ul style="margin:4px 0 0 18px;padding:0">${logItems}</ul></details>` : ''}
        </div>`;
    }

    private renderIdentifyPair(q: PairQuestionDef): string {
        const font = window.currentFontModel;
        const sampleNames =
            q.id === 'ar_num'
                ? ['fourFarsi-ar', 'sixFarsi-ar', 'sevenFarsi-ar']
                : [q.hint];
        const sampleSvg = renderFontGlyphsSvg(font, sampleNames, 56);
        const cards = q.options
            .map(
                (
                    o
                ) => `<div role="button" tabindex="0" class="ml-ccard ml-identify-opt" data-identify="${q.id}:${o.id}">
                    <div class="ml-ccard-top ml-reveal">
                        <span class="ml-reveal-in" style="display:inline-flex;align-items:center;gap:6px"><span class="ml-tick"></span> <span class="ml-reveal-in-label">Not in font</span></span>
                        <span class="ml-reveal-right"><button type="button" class="ml-mainbtn" tabindex="-1">Make main</button></span>
                    </div>
                    <div style="font-size:13px;font-weight:600">${escapeHtml(o.label)}</div>
                    <div>${this.svg(o.glyph, 48)}</div>
                    <div style="font-size:11.5px;color:var(--text-secondary)">${escapeHtml(o.desc)}</div>
                    <div class="ml-identify-opt-cta ml-collapsible">Choose this shape →</div>
                </div>`
            )
            .join('');
        return `<div class="ml-identify-card">
            <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:10px">
                <div>
                    <div class="ml-group-title">${escapeHtml(q.title)}</div>
                    <div style="font-size:14px;font-weight:600;margin:2px 0 10px">${escapeHtml(q.ask)}</div>
                    <div class="ml-collapsible" style="font-size:12px;color:var(--text-secondary);margin:-6px 0 10px">Your font has one drawn <code>${escapeHtml(q.hint)}</code> and no regional alternate, so Counterpunch needs you to identify which shape is currently drawn.</div>
                </div>
                <span class="ml-pill ml-pill-warn ml-collapsible">Identify</span>
            </div>
            ${sampleSvg ? `<div class="ml-sample-box ml-collapsible"><div class="ml-group-title" style="margin-bottom:6px">Currently in ${escapeHtml(this.state?.inspection.name || 'your font')}</div>${sampleSvg}</div>` : ''}
            <div class="ml-identify-prompt ml-collapsible">Select the matching convention:</div>
            <div class="ml-cards-2">${cards}</div>
        </div>`;
    }

    private renderIdentifyFigures(): string {
        const st = this.state!;
        const font = window.currentFontModel;
        const d = st.inspection.figureDetection;
        const figAnalysis = st.inspection.parsedFeatures.figures;
        const guess = guessFigureSet(d, figAnalysis);
        const confirmedSets = FIGURE_SETS.filter((f) => st.lcg.sets[f.s]);
        const defInfo = figAnalysis.bySuffix.get('');
        const pairedSuffixes = defInfo
            ? [...defInfo.sameHeightAs, ...defInfo.sameWidthAs].filter(Boolean)
            : [];
        let helperText = 'Your font has only one set of numbers.';
        if (confirmedSets.length) {
            helperText = `Your font already has ${escapeHtml(fmtList(confirmedSets.map((f) => f.label.toLowerCase())))} numbers, so the default 0–9 is one of the other sets.`;
        } else if (pairedSuffixes.length && defInfo?.width) {
            const pairList = pairedSuffixes
                .map((suf) => `<code>zero${escapeHtml(suf)}</code>`)
                .join(', ');
            const otherWidth =
                defInfo.width === 'proportional' ? 'tabular' : 'proportional';
            helperText = `Your OpenType features pair default 0–9 (${defInfo.width}) with ${pairList} (${otherWidth}), but don’t specify whether they are lining or oldstyle. Confirm the default 0–9 to identify both sets.`;
        } else if (pairedSuffixes.length && defInfo?.height) {
            const pairList = pairedSuffixes
                .map((suf) => `<code>zero${escapeHtml(suf)}</code>`)
                .join(', ');
            const otherHeight =
                defInfo.height === 'lining' ? 'oldstyle' : 'lining';
            helperText = `Your OpenType features pair default 0–9 (${defInfo.height}) with ${pairList} (${otherHeight}), but don’t specify whether they are proportional or tabular. Confirm the default 0–9 to identify both sets.`;
        }
        const sampleSvg = renderFontGlyphsSvg(
            font,
            [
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
            ],
            44,
            true
        );
        const cards = FIGURE_SETS.map((f) => {
            const alreadyIn = st.lcg.sets[f.s];
            const resolvedSuffix = figAnalysis.resolvedByKey[f.s] || `.${f.s}`;
            if (alreadyIn) {
                return `<div class="ml-ccard ml-identify-opt is-already-in" data-fig-card="${f.s}">
                    <div class="ml-ccard-top">
                        <span style="display:inline-flex;align-items:center;gap:6px"><span class="ml-tick on">✓</span> In font</span>
                        <button type="button" class="ml-mainbtn ml-reveal" tabindex="-1" style="margin-bottom:0">Make main</button>
                    </div>
                    <div style="font-size:13px;font-weight:600">${escapeHtml(f.label)}</div>
                    <div>${this.svg(f.keys, 36, true)}</div>
                    <div style="font-size:11.5px;color:var(--text-secondary)">${escapeHtml(f.desc)}</div>
                    <div class="ml-collapsible" style="font-size:11px;color:var(--text-muted);margin-top:auto;padding-top:4px">Found in font as <code>zero${escapeHtml(resolvedSuffix)}</code> … <code>nine${escapeHtml(resolvedSuffix)}</code></div>
                </div>`;
            }
            return `<div role="button" tabindex="0" class="ml-ccard ml-identify-opt" data-identify="figures:${f.s}" data-fig-card="${f.s}">
                <div class="ml-ccard-top ml-reveal">
                    <span class="ml-reveal-in" style="display:inline-flex;align-items:center;gap:6px"><span class="ml-tick"></span> <span class="ml-reveal-in-label">Not in font</span></span>
                    <span class="ml-reveal-right"><button type="button" class="ml-mainbtn" tabindex="-1">Make main</button></span>
                </div>
                <div style="display:flex;justify-content:space-between;align-items:center">
                    <span style="font-size:13px;font-weight:600">${escapeHtml(f.label)}</span>
                    ${f.s === guess ? '<span class="ml-pill ml-pill-used ml-collapsible">Suggested</span>' : ''}
                </div>
                <div>${this.svg(f.keys, 36, true)}</div>
                <div style="font-size:11.5px;color:var(--text-secondary)">${escapeHtml(f.desc)}</div>
                <div class="ml-identify-opt-cta ml-collapsible">Choose this set →</div>
            </div>`;
        }).join('');
        return `<div class="ml-identify-card is-inline-figures">
            <div class="ml-collapsible" style="margin-bottom:10px">
                <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:10px">
                    <div>
                        <div style="font-size:13.5px;font-weight:600">Which numbers did you draw as the default 0–9?</div>
                        <div style="font-size:12px;color:var(--text-secondary);margin-top:2px">${helperText}</div>
                    </div>
                    <span class="ml-pill ml-pill-warn">Identify</span>
                </div>
            </div>
            ${sampleSvg ? `<div class="ml-sample-box ml-collapsible"><div class="ml-group-title" style="margin-bottom:6px">Currently in ${escapeHtml(st.inspection.name)}</div>${sampleSvg}${d ? `<div style="font-size:11.5px;color:var(--text-muted);margin-top:6px">Measured: widths ${d.tabular ? 'are equal → tabular' : `vary (${d.widths.slice(0, 4).join(', ')}…) → proportional`}; 0 is ${d.zeroTop} units tall, cap height is ${d.cap} → ${d.oldstyle ? 'oldstyle' : 'lining'}.</div>` : ''}</div>` : ''}
            <div class="ml-identify-prompt ml-collapsible">Select the matching number set:</div>
            <div class="ml-cards-2">${cards}</div>
        </div>`;
    }

    private render(resetPanelScroll = false): void {
        if (!this.content || !this.state || !this.catalog) return;
        const st = this.state;
        const catalog = this.catalog;
        const font = window.currentFontModel;
        const missing = computeMissingLanguageChars(font, catalog);
        const plan = computeLanguagesPlan(st, catalog);
        const activeSkill = SKILL_BY_KEY[st.skill];
        const skillUsed = isSkillUsed(st, st.skill);

        const filteredSkills = SHIPPED_SKILLS.filter((s) => {
            if (this.usedOnly && !isSkillUsed(st, s.k)) return false;
            const q = this.skillSearch.trim().toLowerCase();
            return !q || s.name.toLowerCase().includes(q);
        }).sort((a, b) => a.name.localeCompare(b.name));

        const skillsHtml = filteredSkills
            .map((s) => {
                const used = isSkillUsed(st, s.k);
                const count = used
                    ? supportedLanguagesForSkill(st, s.k, catalog).length
                    : 0;
                const missList = missing.bySkill[s.k];
                const missChars = new Set<string>();
                for (const item of missList) {
                    for (const c of item.missingChars) missChars.add(c);
                }
                const setupN = this.onboardCountForSkill(s.k);
                return `<button type="button" class="ml-skill-btn ${st.skill === s.k ? 'on' : ''}" data-skill="${s.k}">
                    <span class="ml-skill-sample" ${s.rtl ? 'dir="rtl"' : ''}>${s.sample}</span>
                    <span class="ml-skill-meta">
                        <span class="ml-skill-name">${escapeHtml(s.name)}${missChars.size ? '<span class="menu-notification-dot" title="Missing characters for chosen languages"></span>' : ''}</span>
                        <span class="ml-skill-sub">${used ? `${count} language${count === 1 ? '' : 's'}` : `${catalog.langs[s.data].length} available`}</span>
                    </span>
                    <span class="ml-skill-badges">
                        ${used ? '<span class="ml-pill ml-pill-used">Used</span>' : '<span class="ml-pill ml-pill-muted">Unused</span>'}
                        ${setupN ? `<span class="ml-pill ml-pill-warn">Set up (${setupN})</span>` : ''}
                        ${missChars.size ? `<span class="ml-pill ml-pill-warn">${missChars.size} missing</span>` : ''}
                    </span>
                </button>`;
            })
            .join('');

        const stepSup = skillUsed
            ? supportedLanguagesForSkill(st, st.skill, catalog).length
            : 0;
        const shapeOnboard = this.onboardItems().filter(
            (it) => it.k === st.skill && it.step === 2
        ).length;
        const stepsHtml = [
            {
                n: 1 as const,
                label: 'Languages',
                badge: st.onboard[`targets:${st.skill}`]
                    ? '<span class="ml-pill ml-pill-warn">confirm</span>'
                    : stepSup
                      ? `<span class="ml-pill ml-pill-muted">${stepSup}</span>`
                      : ''
            },
            {
                n: 2 as const,
                label: 'Letter shapes',
                badge: shapeOnboard
                    ? `<span class="ml-pill ml-pill-warn">${shapeOnboard}</span>`
                    : ''
            },
            {
                n: 3 as const,
                label: 'Extras',
                badge:
                    st.onboard.figures &&
                    activeSkill.inherits.includes(LCG_BASE_ID)
                        ? '<span class="ml-pill ml-pill-warn">identify</span>'
                        : ''
            }
        ]
            .map(
                (item) =>
                    `<button type="button" class="ml-step-btn ${st.step === item.n ? 'on' : ''}" data-step="${item.n}"><span>${item.n}</span> ${item.label} ${item.badge}</button>`
            )
            .join('');

        const panelHtml =
            st.step === 1
                ? this.renderLanguagesStep(missing)
                : st.step === 2
                  ? this.renderShapesStep()
                  : this.renderExtrasStep();

        const usedNames = SHIPPED_SKILLS.filter((s) =>
            isSkillUsed(st, s.k)
        ).map((s) => s.name);

        const reviewHtml = this.reviewOpen ? this.renderReviewModal(plan) : '';

        const prevPanelScroll =
            this.content.querySelector('.ml-panel')?.scrollTop ?? 0;
        const prevSidebarScroll =
            this.content.querySelector('.ml-sidebar')?.scrollTop ?? 0;

        this.content.innerHTML = `
            <div class="ml-saved-banner">
                <span class="ml-pill ml-pill-used">Saved in font</span>
                <div style="flex:1 1 260px">
                    <strong>Ticked languages are saved in the font.</strong> Whenever a language’s definition is updated with new characters (or a required glyph is missing), Counterpunch shows a notification dot so you can add them in one click. Letter shapes, numbers, and extras are read straight from your glyphs.
                </div>
            </div>
            ${this.renderSetupBanner()}
            <div class="ml-body">
                <aside class="ml-sidebar">
                    <div class="ml-sidebar-head">
                        <span class="ml-group-title">Skills</span>
                        <label class="ml-used-only"><input type="checkbox" id="ml-used-only" ${this.usedOnly ? 'checked' : ''} /> Used only</label>
                    </div>
                    <input id="ml-skill-search" class="ml-input" placeholder="Filter skills" value="${escapeHtml(this.skillSearch)}" />
                    <div class="ml-skills-list">${skillsHtml || '<div style="font-size:12px;color:var(--text-muted);padding:6px">No skill matches.</div>'}</div>
                    <div style="font-size:11.5px;color:var(--text-muted);padding:4px 2px">A skill becomes used as soon as you tick one of its languages.</div>
                </aside>
                <section class="ml-main">
                    <div class="ml-skill-head">
                        <div style="display:flex;align-items:center;gap:10px">
                            <span style="font-size:24px" ${activeSkill.rtl ? 'dir="rtl"' : ''}>${activeSkill.sample}</span>
                            <div>
                                <div style="display:flex;align-items:center;gap:8px;font-size:15px;font-weight:600">
                                    ${escapeHtml(activeSkill.name)}
                                    ${skillUsed ? '<span class="ml-pill ml-pill-used">Used</span>' : '<span class="ml-pill ml-pill-muted">Unused</span>'}
                                </div>
                                <div style="font-size:11.5px;color:var(--text-muted)">${escapeHtml(activeSkill.id)}${activeSkill.inherits.includes(LCG_BASE_ID) ? ' · shares Numbers and Letters extras with Latin, Cyrillic and Greek' : ''}</div>
                            </div>
                        </div>
                    </div>
                    <nav class="ml-steps">${stepsHtml}</nav>
                    <div class="ml-panel">${
                        st.inspection.needsConvertToCounterpunch
                            ? `<div class="ml-missing-banner" style="margin-bottom:12px">
                                <div class="ml-missing-banner-text">
                                    <div><strong>Convert to Counterpunch recommended first</strong></div>
                                    <div style="color:var(--text-secondary)">${
                                        st.inspection.featureSuffixRenameCount >
                                        0
                                            ? `This font has ${st.inspection.featureSuffixRenameCount} glyph${st.inspection.featureSuffixRenameCount === 1 ? '' : 's'} with non-Counterpunch feature suffixes. Run Convert to Counterpunch so Counterpunch can normalize them and keep your OpenType features in sync.`
                                            : 'This font’s OpenType features are not yet managed by Counterpunch. Run Convert to Counterpunch first so Counterpunch can keep your features in sync.'
                                    }</div>
                                </div>
                                <button type="button" class="dialog-button" data-open-convert>Convert to Counterpunch…</button>
                            </div>`
                            : ''
                    }${panelHtml}</div>
                </section>
            </div>
            <div class="ml-footer">
                <div style="font-size:12.5px">
                    <strong>${plan.supportedCount}</strong> languages · <strong>${fmtPop(plan.totalSpeakers)}</strong> speakers · ${usedNames.length ? escapeHtml(fmtList(usedNames)) : 'no skill used yet'}
                    <div style="font-size:11.5px;color:var(--text-muted)">
                        <strong>${plan.newCodepointCount + plan.newExtraGlyphCount}</strong> new character${plan.newCodepointCount + plan.newExtraGlyphCount === 1 ? '' : 's'} to add
                    </div>
                </div>
                <div style="display:flex;gap:8px;align-items:center">
                    <button type="button" class="dialog-button" data-close-dialog>Cancel</button>
                    <button type="button" class="dialog-button dialog-button-primary" data-open-review>Review changes</button>
                </div>
            </div>
            ${reviewHtml}
        `;
        const nextPanel = this.content.querySelector('.ml-panel');
        if (nextPanel)
            nextPanel.scrollTop = resetPanelScroll ? 0 : prevPanelScroll;
        const nextSidebar = this.content.querySelector('.ml-sidebar');
        if (nextSidebar) nextSidebar.scrollTop = prevSidebarScroll;
    }

    private renderLanguagesStep(missing: MissingLanguageReport): string {
        const st = this.state!;
        const catalog = this.catalog!;
        const k = st.skill;
        const s = SKILL_BY_KEY[k];
        const all = catalog.langs[s.data];
        const picks = st.picks[k];
        const sup = isSkillUsed(st, k)
            ? supportedLanguagesForSkill(st, k, catalog)
            : [];
        const q = this.search.trim().toLowerCase();
        const reg = this.region[k] || 'all';
        const maxLog = Math.log10(2e9);

        const fontChars = new Set<string>(
            [...st.inspection.codepoints].map((cp) => String.fromCodePoint(cp))
        );
        const analyzed = isSkillUsed(st, k)
            ? analyzeSkillChars(st, k, catalog)
            : null;
        const have = analyzed
            ? new Set<string>([
                  ...analyzed.draw,
                  ...analyzed.marks,
                  ...analyzed.built
              ])
            : null;

        const matches = (l: LanguageEntry): boolean =>
            !q ||
            `${l.name} ${l.auto} ${l.where.join(' ')}`
                .toLowerCase()
                .includes(q);
        const inReg = (l: LanguageEntry): boolean =>
            reg === 'all' || l.regions.includes(reg);
        const sorted = all
            .filter((l) => matches(l) && inReg(l))
            .sort((a, b) => b.pop - a.pop || a.name.localeCompare(b.name));
        const mine = sorted.filter((l) => picks.includes(l.id));
        const rest = sorted.filter((l) => !picks.includes(l.id));
        const limitKey = `${k}:${reg}`;
        const limit = q ? rest.length : this.shown[limitKey] || 20;
        const shown = rest.slice(0, limit);

        // Missing characters banner for this skill's saved languages
        const skillMissing = missing.bySkill[k];
        let missingBanner = '';
        if (skillMissing.length > 0) {
            const uniqueChars: string[] = [];
            const seen = new Set<string>();
            for (const item of skillMissing) {
                for (const c of item.missingChars) {
                    if (!seen.has(c)) {
                        seen.add(c);
                        uniqueChars.push(c);
                    }
                }
            }
            const langNames = skillMissing.slice(0, 4).map((m) => m.lang.name);
            missingBanner = `<div class="ml-missing-banner">
                <div class="ml-missing-banner-text">
                    <div><span class="menu-notification-dot" style="margin-right:6px"></span><strong>${uniqueChars.length} missing character${uniqueChars.length === 1 ? '' : 's'}</strong> for ${escapeHtml(fmtList(langNames))}${skillMissing.length > 4 ? ` and ${skillMissing.length - 4} more` : ''}</div>
                    <div class="ml-missing-chars">${uniqueChars
                        .slice(0, 24)
                        .map(
                            (c) =>
                                `<span class="ml-chr">${escapeHtml(/\p{M}/u.test(c) ? `◌${c}` : c)}</span>`
                        )
                        .join(
                            ''
                        )}${uniqueChars.length > 24 ? `<span style="font-size:11.5px;color:var(--text-muted);align-self:center">+${uniqueChars.length - 24}</span>` : ''}</div>
                </div>
                <button type="button" class="dialog-button dialog-button-primary" data-add-missing="${k}" ${this.isApplying ? 'disabled' : ''}>Add ${uniqueChars.length} missing character${uniqueChars.length === 1 ? '' : 's'}</button>
            </div>`;
        }

        // Per-skill onboarding targets confirmation bar
        let targetsCard = '';
        if (st.onboard[`targets:${k}`]) {
            targetsCard = `<div class="ml-missing-banner" style="margin-bottom:14px">
                <div class="ml-missing-banner-text">
                    <div style="display:flex;align-items:center;gap:8px">
                        <strong>Confirm your ${escapeHtml(s.name)} languages (${picks.length})</strong>
                        <span class="ml-pill ml-pill-warn">Confirm</span>
                    </div>
                    <div style="color:var(--text-secondary)">Your glyphs already cover ${picks.length} ${escapeHtml(s.name)} language${picks.length === 1 ? '' : 's'}. Untick any you don’t want saved for update notifications (or use <strong>Select all</strong> below to clear), then confirm.</div>
                </div>
                <button type="button" class="dialog-button dialog-button-primary" data-targets-confirm="${k}">Confirm ${escapeHtml(s.name)} languages</button>
            </div>`;
        }

        const renderRow = (l: LanguageEntry): string => {
            const picked = picks.includes(l.id);
            const inc = !picked && sup.includes(l.id);
            const missFromFont = picked
                ? missingCharsForLanguage(l, fontChars, st.level, catalog)
                : [];
            const missFromPlan =
                !picked && !inc && have
                    ? missingCharsForLanguage(l, have, st.level, catalog)
                    : [];
            const w = l.pop
                ? Math.max(
                      4,
                      Math.round(
                          (Math.log10(Math.max(l.pop, 10)) / maxLog) * 100
                      )
                  )
                : 0;
            const where = l.regions.includes('Historical')
                ? 'Historical'
                : l.where.length
                  ? `${escapeHtml(l.where.slice(0, 2).join(', '))}${l.n > 2 ? ` <span style="opacity:.7">+${l.n - 2}</span>` : ''}`
                  : '—';
            const special = levelTokens(l, 'letters', catalog)
                .filter((t) => !s.baseline || !s.baseline.includes(t))
                .slice(0, 8);
            return `<div class="ml-row" data-lang="${escapeHtml(l.id)}">
                <div class="ml-row-lang">
                    <input type="checkbox" ${picked ? 'checked' : ''} style="pointer-events:none" tabindex="-1" />
                    <div style="min-width:0">
                        <div style="font-size:13px;font-weight:500;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">
                            ${escapeHtml(l.name)}
                            ${missFromFont.length ? `<span class="ml-pill ml-pill-warn" style="margin-left:4px" title="Missing from font">+${missFromFont.length} missing</span>` : ''}
                            ${inc ? '<span class="ml-pill ml-pill-ok" style="margin-left:4px" title="Characters already in font — tick to save and track updates">included</span>' : ''}
                            ${missFromPlan.length > 0 && missFromPlan.length <= 3 ? `<span class="ml-pill ml-pill-muted" style="margin-left:4px">needs ${escapeHtml(missFromPlan.map((c) => (/\p{M}/u.test(c) ? `◌${c}` : c)).join(' '))}</span>` : ''}
                        </div>
                        ${l.auto && l.auto !== l.name ? `<div style="font-size:11.5px;color:var(--text-muted);overflow:hidden;text-overflow:ellipsis;white-space:nowrap" ${s.rtl ? 'dir="rtl" style="text-align:left"' : ''}>${escapeHtml(l.auto)}</div>` : ''}
                    </div>
                </div>
                <div style="font-size:12px;color:var(--text-secondary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="${escapeHtml(l.where.join(', '))}">${where}</div>
                <div style="display:flex;align-items:center;gap:6px">
                    <div class="ml-bar"><span style="width:${w}%"></span></div>
                    <span style="font-size:11.5px;color:var(--text-secondary);font-variant-numeric:tabular-nums">${fmtPop(l.pop)}</span>
                </div>
                <div style="font-size:12.5px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap" ${s.rtl ? 'dir="rtl" style="text-align:left"' : ''}>${special.length ? escapeHtml(special.join(' ')) : '<span style="font-size:11.5px;color:var(--text-muted)">basic letters</span>'}</div>
            </div>`;
        };

        const renderTable = (
            rows: LanguageEntry[],
            kind: 'mine' | 'rest',
            checked: boolean
        ): string => `<div class="ml-table">
            <div class="ml-table-head">
                <label style="display:inline-flex;align-items:center;gap:8px;cursor:pointer;color:var(--text-primary);font-weight:600;user-select:none">
                    <input type="checkbox" ${checked ? 'checked' : ''} data-selectall="${kind}" />
                    <span>Select all</span>
                </label>
                <div>Spoken in</div>
                <div>Speakers</div>
                <div>Special letters</div>
            </div>
            <div>${rows.map(renderRow).join('')}</div>
        </div>`;

        const chips = [
            `<button type="button" class="ml-chip ${reg === 'all' ? 'on' : ''}" data-region="all">All <span style="opacity:.7">${all.length}</span></button>`,
            ...s.groups.map((g) => {
                const count = all.filter((l) => l.regions.includes(g)).length;
                return `<button type="button" class="ml-chip ${reg === g ? 'on' : ''}" data-region="${escapeHtml(g)}">${escapeHtml(g)} <span style="opacity:.7">${count}</span></button>`;
            })
        ].join('');

        return `
            <div style="display:flex;flex-wrap:wrap;align-items:flex-end;justify-content:space-between;gap:10px;margin-bottom:12px">
                <div>
                    <div style="font-size:15px;font-weight:600">Who should be able to read your font?</div>
                    <div style="font-size:12.5px;color:var(--text-secondary)">Tick the languages you want saved in the font and tracked for character updates.</div>
                </div>
                <input id="ml-lang-search" class="ml-input" style="width:240px" placeholder="Search languages or countries" value="${escapeHtml(this.search)}" />
            </div>
            ${targetsCard}
            ${missingBanner}
            <div class="ml-soft" style="margin-bottom:12px">
                <div style="display:flex;align-items:center;justify-content:space-between;gap:8px">
                    <span style="font-size:13px;font-weight:600">What counts as supporting a language?</span>
                    <span class="ml-pill ml-pill-ok">Same for all writing scripts</span>
                </div>
                <div class="ml-levels">
                    ${SUPPORT_LEVELS.map(
                        (lv) =>
                            `<button type="button" class="ml-opt ${st.level === lv.id ? 'on' : ''}" data-level="${lv.id}"><div style="font-size:13px;font-weight:600">${lv.label}</div><div style="font-size:11.5px;color:var(--text-secondary)">${lv.desc}</div></button>`
                    ).join('')}
                </div>
            </div>
            <div class="ml-chips">${chips}</div>
            ${
                mine.length
                    ? `<div style="margin-bottom:16px">
                        <div style="display:flex;justify-content:space-between;align-items:baseline;margin-bottom:6px">
                            <div style="font-size:13px;font-weight:600">Your languages <span style="font-weight:400;color:var(--text-muted);margin-left:4px">${mine.length}</span></div>
                            <div style="font-size:11.5px;color:var(--text-muted)">Saved in font · notified when character definitions change</div>
                        </div>
                        ${renderTable(mine, 'mine', true)}
                    </div>`
                    : ''
            }
            <div>
                <div style="font-size:13px;font-weight:600;margin-bottom:6px">
                    ${q ? 'Search results' : reg === 'all' ? 'All languages' : escapeHtml(reg)}
                    <span style="font-weight:400;color:var(--text-muted);margin-left:4px">${rest.length} more, most spoken first</span>
                </div>
                ${shown.length ? renderTable(shown, 'rest', false) : '<div class="ml-soft" style="text-align:center;color:var(--text-muted)">No other language matches.</div>'}
                ${rest.length > shown.length ? `<button type="button" class="dialog-button" style="margin-top:8px" data-more="${escapeHtml(limitKey)}">Show ${Math.min(40, rest.length - shown.length)} more</button>` : ''}
            </div>
        `;
    }

    private renderPairCard(q: PairQuestionDef): string {
        if (this.state?.onboard[q.id]) {
            return this.renderIdentifyPair(q);
        }
        const c = this.ch(q.id);
        const main = c.main || q.options[0].id;
        const alt = !!c.alt;
        const cards = q.options
            .map((o) => {
                const isMain = main === o.id;
                const isIn = isMain || alt;
                return `<div role="button" tabindex="0" class="ml-ccard ${isMain ? 'is-main' : ''} ${!isIn ? 'is-out' : ''}" data-incl="${q.id}:${o.id}">
                    <div class="ml-ccard-top">
                        <span style="display:inline-flex;align-items:center;gap:6px"><span class="ml-tick ${isIn ? 'on' : ''}">${isIn ? '✓' : ''}</span> ${isIn ? 'In font' : 'Not in font'}</span>
                        ${isMain ? '<span class="ml-pill ml-pill-used">Main</span>' : `<button type="button" class="ml-mainbtn" data-main="${q.id}:${o.id}">Make main</button>`}
                    </div>
                    <div style="font-size:13px;font-weight:600">${escapeHtml(o.label)}</div>
                    <div>${this.svg(o.glyph, 48)}</div>
                    <div style="font-size:11.5px;color:var(--text-secondary)">${escapeHtml(o.desc)}</div>
                </div>`;
            })
            .join('');
        return `<div class="ml-soft" style="margin-bottom:12px">
            <div class="ml-group-title">${escapeHtml(q.title)}</div>
            <div style="font-size:14px;font-weight:600;margin:2px 0 10px">${escapeHtml(q.ask)}</div>
            <div class="ml-cards-2">${cards}</div>
        </div>`;
    }

    private renderShapesStep(): string {
        const st = this.state!;
        const k = st.skill;
        const s = SKILL_BY_KEY[k];
        if (!isSkillUsed(st, k)) {
            return `<div class="ml-soft" style="text-align:center;padding:24px">Tick at least one ${escapeHtml(s.name)} language first.</div>`;
        }
        const blocks: string[] = [];
        const pairs = PAIR_QUESTIONS[k] || [];
        for (const q of pairs) {
            if (isPairQuestionRelevant(st, k, q, this.catalog!)) {
                blocks.push(this.renderPairCard(q));
            }
        }
        if (k === 'latin' && st.picks.latin.includes('pol_Latn')) {
            const on = st.choices.polish?.main === 'kreska';
            blocks.push(`<div class="ml-soft" style="margin-bottom:12px">
                <div class="ml-group-title">Polish accent (kreska)</div>
                <div style="font-size:14px;font-weight:600;margin:2px 0 10px">Do you want a steeper acute accent for Polish?</div>
                <div class="ml-cards-2">
                    <div class="ml-ccard is-main">
                        <div class="ml-ccard-top"><span><span class="ml-tick on">✓</span> In font</span><span class="ml-pill ml-pill-used">Main</span></div>
                        <div style="font-size:13px;font-weight:600">Standard acute</div>
                        <div>${this.svg(['cacute_intl'], 48)}</div>
                        <div style="font-size:11.5px;color:var(--text-secondary)">Used by default across Latin languages.</div>
                    </div>
                    <div role="button" tabindex="0" class="ml-ccard ${on ? '' : 'is-out'}" data-incl="polish:kreska">
                        <div class="ml-ccard-top"><span><span class="ml-tick ${on ? 'on' : ''}">${on ? '✓' : ''}</span> ${on ? 'In font' : 'Not in font'}</span></div>
                        <div style="font-size:13px;font-weight:600">Polish kreska</div>
                        <div>${this.svg(['cacute_polish'], 48)}</div>
                        <div style="font-size:11.5px;color:var(--text-secondary)">Steeper acute used automatically in Polish text (1 extra mark).</div>
                    </div>
                </div>
            </div>`);
        }
        if (k === 'cyrillic') {
            const style =
                st.choices.cyr_style?.main === 'italic' ? 'italic' : 'upright';
            const mainTrad = (st.choices.cyr_trad?.main ||
                'east_slavic') as CyrillicTradKey;
            const alts = st.choices.cyr_trad?.alts || {};
            blocks.push(`<div class="ml-soft" style="margin-bottom:12px">
                <div class="ml-group-title">Upright or italic</div>
                <div style="font-size:14px;font-weight:600;margin:2px 0 10px">Is this Cyrillic font upright or italic?</div>
                <div class="ml-cards-2">
                    ${(['upright', 'italic'] as const)
                        .map(
                            (
                                mode
                            ) => `<div role="button" tabindex="0" class="ml-ccard ${style === mode ? 'is-main' : 'is-out'}" data-main="cyr_style:${mode}">
                            <div class="ml-ccard-top"><span><span class="ml-tick ${style === mode ? 'on' : ''}">${style === mode ? '✓' : ''}</span> ${style === mode ? 'Selected' : 'Select'}</span></div>
                            <div style="font-size:13px;font-weight:600">${mode === 'upright' ? 'Upright' : 'Italic'}</div>
                            <div>${this.svg(mode === 'upright' ? ['cy_up_ru_be', 'cy_up_ru_ge', 'cy_up_ru_de', 'cy_up_ru_pe', 'cy_up_ru_te'] : ['cy_it_ru_be', 'cy_it_ru_ge', 'cy_it_ru_de', 'cy_it_ru_pe', 'cy_it_ru_te'], 42)}</div>
                        </div>`
                        )
                        .join('')}
                </div>
            </div>`);
            const tradKeys = Object.keys(CYRILLIC_TRADS) as CyrillicTradKey[];
            const cyrPreviewKeys = (t: CyrillicTradKey): string[] => {
                if (style === 'italic') {
                    if (t === 'bulgarian')
                        return [
                            'cy_it_bg_ge',
                            'cy_it_bg_de',
                            'cy_it_bg_pe',
                            'cy_it_bg_te'
                        ];
                    if (t === 'serbian')
                        return [
                            'cy_it_sr_be',
                            'cy_it_sr_ge',
                            'cy_it_sr_de',
                            'cy_it_sr_pe',
                            'cy_it_sr_te'
                        ];
                    if (t === 'macedonian')
                        return [
                            'cy_it_sr_be',
                            'cy_it_mk_gje',
                            'cy_it_sr_de',
                            'cy_it_sr_pe',
                            'cy_it_sr_te'
                        ];
                    return [
                        'cy_it_ru_be',
                        'cy_it_ru_ge',
                        'cy_it_ru_de',
                        'cy_it_ru_pe',
                        'cy_it_ru_te'
                    ];
                }
                if (t === 'bulgarian')
                    return [
                        'cy_up_bg_ge',
                        'cy_up_bg_de',
                        'cy_up_bg_pe',
                        'cy_up_bg_te'
                    ];
                if (t === 'serbian' || t === 'macedonian')
                    return [
                        'cy_up_sr_be',
                        'cy_up_ru_ge',
                        'cy_up_ru_de',
                        'cy_up_ru_pe',
                        'cy_up_ru_te'
                    ];
                return [
                    'cy_up_ru_be',
                    'cy_up_ru_ge',
                    'cy_up_ru_de',
                    'cy_up_ru_pe',
                    'cy_up_ru_te'
                ];
            };
            blocks.push(`<div class="ml-soft" style="margin-bottom:12px">
                <div class="ml-group-title">Cyrillic regional styles</div>
                <div style="font-size:14px;font-weight:600;margin:2px 0 10px">Which regional Cyrillic style is your main one?</div>
                <div class="ml-cards-2">
                    ${tradKeys
                        .map((t) => {
                            const isMain = mainTrad === t;
                            const isIn = isMain || !!alts[t];
                            return `<div role="button" tabindex="0" class="ml-ccard ${isMain ? 'is-main' : ''} ${!isIn ? 'is-out' : ''}" data-incl="cyr_trad:${t}">
                                <div class="ml-ccard-top">
                                    <span><span class="ml-tick ${isIn ? 'on' : ''}">${isIn ? '✓' : ''}</span> ${isIn ? 'In font' : 'Not in font'}</span>
                                    ${isMain ? '<span class="ml-pill ml-pill-used">Main</span>' : `<button type="button" class="ml-mainbtn" data-main="cyr_trad:${t}">Make main</button>`}
                                </div>
                                <div style="font-size:13px;font-weight:600">${escapeHtml(CYRILLIC_TRADS[t].label)}</div>
                                <div>${this.svg(cyrPreviewKeys(t), 40)}</div>
                                <div style="font-size:11.5px;color:var(--text-secondary)">${escapeHtml(CYRILLIC_TRADS[t].desc)}</div>
                            </div>`;
                        })
                        .join('')}
                </div>
            </div>`);
        }
        if (k === 'greek') {
            if (st.lcg.smallcaps) {
                const mode =
                    st.choices.gr_sc?.main === 'keep' ? 'keep' : 'drop';
                blocks.push(`<div class="ml-soft" style="margin-bottom:12px">
                    <div class="ml-group-title">Greek small caps</div>
                    <div style="font-size:14px;font-weight:600;margin:2px 0 10px">Should Greek small caps keep or drop accents?</div>
                    <div class="ml-cards-2">
                        <div role="button" tabindex="0" class="ml-ccard ${mode === 'drop' ? 'is-main' : 'is-out'}" data-main="gr_sc:drop">
                            <div class="ml-ccard-top"><span><span class="ml-tick ${mode === 'drop' ? 'on' : ''}">${mode === 'drop' ? '✓' : ''}</span> ${mode === 'drop' ? 'Selected' : 'Select'}</span></div>
                            <div style="font-size:13px;font-weight:600">Drop tonos, keep dialytika</div>
                            <div>${this.svg(['gr_sc_alpha_drop', 'gr_sc_iota_dier'], 44)}</div>
                            <div style="font-size:11.5px;color:var(--text-secondary)">Standard editorial convention for Greek small caps.</div>
                        </div>
                        <div role="button" tabindex="0" class="ml-ccard ${mode === 'keep' ? 'is-main' : 'is-out'}" data-main="gr_sc:keep">
                            <div class="ml-ccard-top"><span><span class="ml-tick ${mode === 'keep' ? 'on' : ''}">${mode === 'keep' ? '✓' : ''}</span> ${mode === 'keep' ? 'Selected' : 'Select'}</span></div>
                            <div style="font-size:13px;font-weight:600">Keep accents</div>
                            <div>${this.svg(['gr_sc_alpha_keep', 'gr_sc_iota_dier_tonos'], 44)}</div>
                            <div style="font-size:11.5px;color:var(--text-secondary)">Keeps tonos on small caps (adds tonoscomb.sc).</div>
                        </div>
                    </div>
                </div>`);
            } else {
                blocks.push(
                    '<div class="ml-soft" style="color:var(--text-secondary)">Turn on <strong>Small caps</strong> in Extras to choose how Greek small caps handle accents.</div>'
                );
            }
        }
        if (!blocks.length) {
            return '<div class="ml-soft" style="text-align:center;padding:24px">Your selected languages agree on every letter shape.</div>';
        }
        return blocks.join('');
    }

    private renderExtrasStep(): string {
        const st = this.state!;
        const s = SKILL_BY_KEY[st.skill];
        if (s.inherits.includes(LCG_BASE_ID)) {
            const L = st.lcg;
            const figCards = FIGURE_SETS.map((f) => {
                const isMain = L.def === f.s;
                const isIn = isMain || L.sets[f.s];
                return `<div role="button" tabindex="0" class="ml-ccard ${isMain ? 'is-main' : ''} ${!isIn ? 'is-out' : ''}" data-incl="fig:${f.s}">
                    <div class="ml-ccard-top">
                        <span><span class="ml-tick ${isIn ? 'on' : ''}">${isIn ? '✓' : ''}</span> ${isIn ? 'In font' : 'Not in font'}</span>
                        ${isMain ? '<span class="ml-pill ml-pill-used">Main</span>' : `<button type="button" class="ml-mainbtn" data-main="fig:${f.s}">Make main</button>`}
                    </div>
                    <div style="font-size:13px;font-weight:600">${escapeHtml(f.label)}</div>
                    <div>${this.svg(f.keys, 36, true)}</div>
                    <div style="font-size:11.5px;color:var(--text-secondary)">${escapeHtml(f.desc)}</div>
                </div>`;
            }).join('');

            const extraRow = (
                on: boolean,
                key: string,
                title: string,
                desc: string,
                preview: string
            ): string => `<div class="ml-extra-row">
                <div class="ml-switch ${on ? 'on' : ''}" data-lcg="${key}" role="switch" aria-checked="${on}"></div>
                <div style="flex:1"><div style="font-size:13px;font-weight:600">${escapeHtml(title)}</div><div style="font-size:11.5px;color:var(--text-secondary)">${escapeHtml(desc)}</div></div>
                <div>${preview}</div>
            </div>`;

            return `<div class="ml-soft" style="margin-bottom:14px">
                <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:10px">
                    <div style="font-size:14px;font-weight:600">Numbers</div>
                    <span class="ml-pill ml-pill-ok">Shared across Latin, Cyrillic &amp; Greek</span>
                </div>
                ${st.onboard.figures ? this.renderIdentifyFigures() : `<div class="ml-cards-2" style="margin-bottom:10px">${figCards}</div>`}
                ${extraRow(L.zero, 'zero', 'Slashed zero', 'Tells 0 and O apart, for code and tables.', this.svg(['fig_0_slash'], 28))}
                ${extraRow(L.fractions, 'fractions', 'Fractions', 'Any fraction, like 3/8 or 17/32, typed with a slash.', '<span style="font-size:20px">½ ¾</span>')}
                ${extraRow(L.scripts, 'scripts', 'Superscript & subscript numbers', 'For footnotes and formulas, like x² or H₂O.', '<span style="font-size:20px">x² H₂</span>')}
            </div>
            <div class="ml-soft">
                <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:6px">
                    <div style="font-size:14px;font-weight:600">Letters</div>
                    <span class="ml-pill ml-pill-ok">Shared across Latin, Cyrillic &amp; Greek</span>
                </div>
                ${extraRow(L.smallcaps, 'smallcaps', 'Small caps', 'Capitals at lowercase height. You draw only plain letters; accented ones are built for you.', this.svg(['a_sc', 'h_sc'], 28))}
                ${extraRow(L.caps, 'caps', 'Capital punctuation', 'Hyphens, brackets and guillemets raised for ALL CAPS text.', '<span style="font-size:18px">(H-H)</span>')}
            </div>`;
        }
        if (st.skill === 'arabic') {
            const connSvg = this.previews?.connSvg || {};
            return `<div class="ml-soft">
                <div style="font-size:14px;font-weight:600;margin-bottom:4px">Joining styles</div>
                <div style="font-size:12px;color:var(--text-secondary);margin-bottom:10px">Special connections between letters, drawn as extra glyphs and switched on automatically.</div>
                ${ARABIC_CONNECTIONS.map(
                    (c) => `<div class="ml-extra-row">
                        <div class="ml-switch ${st.arabic[c.id] ? 'on' : ''}" data-ar="${c.id}" role="switch" aria-checked="${!!st.arabic[c.id]}"></div>
                        <div style="flex:1"><div style="font-size:13px;font-weight:600">${escapeHtml(c.title)}</div><div style="font-size:11.5px;color:var(--text-secondary)">${escapeHtml(c.desc)}</div></div>
                        <div style="width:96px">${connSvg[c.id] || ''}</div>
                    </div>`
                ).join('')}
            </div>`;
        }
        return '<div class="ml-soft" style="text-align:center;color:var(--text-muted)">This skill has no extras.</div>';
    }

    private renderReviewModal(
        plan: ReturnType<typeof computeLanguagesPlan>
    ): string {
        const st = this.state!;
        const comp = st.compositionOutput;
        return `<div class="ml-review-overlay" data-review-backdrop>
            <div class="ml-review-card" role="dialog" aria-modal="true" aria-label="Review changes">
                <div class="info-popup-header">
                    <h3>Review changes</h3>
                    <button type="button" class="info-popup-close" data-close-review aria-label="Close Review changes">
                        <span class="material-symbols-outlined">close</span>
                    </button>
                </div>
                <div class="ml-review-body">
                    <div class="ml-stats-3">
                        <div class="ml-soft"><div style="font-size:18px;font-weight:600">${this.reviewPreview ? this.reviewPreview.drawNew : '…'}</div><div style="font-size:11.5px;color:var(--text-muted)">new glyphs to draw</div></div>
                        <div class="ml-soft"><div style="font-size:18px;font-weight:600">${this.reviewPreview ? this.reviewPreview.builtNew : '…'}</div><div style="font-size:11.5px;color:var(--text-muted)">built automatically</div></div>
                        <div class="ml-soft"><div style="font-size:18px;font-weight:600">${this.reviewPreview ? this.reviewPreview.totalNew : '…'}</div><div style="font-size:11.5px;color:var(--text-muted)">total new glyphs added</div></div>
                    </div>
                    <div class="ml-soft">
                        <div style="font-size:13px;font-weight:600">How new composite letters are built</div>
                        <div style="font-size:11.5px;color:var(--text-secondary);margin-top:3px">
                            Saved per font and shared with <strong>Manage Character Sets</strong>. Applies only to newly added composite letters (such as Ä from A and ¨) — glyphs already in the font are never changed, so mixed fonts stay untouched. To convert an existing glyph later, right-click it in the glyph overview.
                        </div>
                        <div class="ml-comp-choice">
                            <button type="button" class="ml-opt ${comp === 'ccmp' ? 'on' : ''}" data-comp="ccmp">
                                <div style="font-size:12.5px;font-weight:600">On-the-fly Composition (ccmp)</div>
                                <div style="font-size:11.5px;color:var(--text-secondary);margin-top:2px">You draw only base shapes and marks. Counterpunch writes a managed ccmp rule so apps assemble complete letters on the fly — fewer glyphs to maintain.</div>
                            </button>
                            <button type="button" class="ml-opt ${comp === 'materialized' ? 'on' : ''}" data-comp="materialized">
                                <div style="font-size:12.5px;font-weight:600">Components</div>
                                <div style="font-size:11.5px;color:var(--text-secondary);margin-top:2px">Each accented letter or joining form is added as its own glyph built from automatic components pointing to the base shapes.</div>
                            </button>
                        </div>
                    </div>
                    ${
                        plan.changes.length
                            ? `<div><div style="font-size:13px;font-weight:600;margin-bottom:6px">Changes to existing glyphs</div>${plan.changes
                                  .map(
                                      (c) =>
                                          `<div class="ml-soft" style="margin-bottom:6px;border-color:var(--font-context-focused-bg)"><div style="font-size:12.5px;font-weight:600">${escapeHtml(c.title)}</div><ul style="margin:4px 0 0 18px;font-size:12px;color:var(--text-secondary)">${c.lines.map((l) => `<li>${escapeHtml(l)}</li>`).join('')}</ul></div>`
                                  )
                                  .join('')}</div>`
                            : ''
                    }
                    <div style="font-size:12.5px;display:flex;flex-direction:column;gap:4px">
                        <div>✓ Nothing you have drawn is deleted.</div>
                        <div>✓ Your <strong>${plan.pickedCount}</strong> ticked language${plan.pickedCount === 1 ? '' : 's'} (at the “${SUPPORT_LEVELS.find((l) => l.id === st.level)?.label || st.level}” level) will be saved in the font. Counterpunch will notify you whenever a language definition adds new characters.</div>
                    </div>
                </div>
                <div class="ml-footer">
                    <span style="font-size:11.5px;color:var(--text-muted)">Features: ${plan.features.length ? escapeHtml(plan.features.join(', ')) : '—'}</span>
                    <div style="display:flex;gap:8px">
                        <button type="button" class="dialog-button" data-close-review>Back</button>
                        <button type="button" class="dialog-button dialog-button-primary" data-apply-languages ${this.isApplying ? 'disabled' : ''}>${this.isApplying ? 'Applying…' : 'Apply'}</button>
                    </div>
                </div>
            </div>
        </div>`;
    }

    private onContentClick(event: Event): void {
        const target = event.target as HTMLElement | null;
        if (!target || !this.state || !this.catalog) return;

        if (target.hasAttribute('data-review-backdrop')) {
            this.reviewOpen = false;
            this.reviewPreview = null;
            this.reviewPreviewSeq++;
            this.render();
            return;
        }

        const el = target.closest<HTMLElement>(
            '[data-skill],[data-step],[data-lang],[data-level],[data-region],[data-more],[data-main],[data-incl],[data-lcg],[data-ar],[data-open-review],[data-close-review],[data-close-dialog],[data-apply-languages],[data-comp],[data-add-missing],[data-targets-confirm],[data-identify],[data-open-convert]'
        );
        if (!el) return;
        const d = el.dataset;
        const st = this.state;

        if (d.skill) {
            st.skill = d.skill as SkillKey;
            this.search = '';
            this.render(true);
            return;
        } else if (d.step) {
            st.step = Number(d.step) as 1 | 2 | 3;
            this.render(true);
            return;
        } else if (d.lang) {
            const p = st.picks[st.skill];
            st.picks[st.skill] = p.includes(d.lang)
                ? p.filter((x) => x !== d.lang)
                : [...p, d.lang];
        } else if (d.level) {
            st.level = d.level as SupportLevel;
        } else if (d.region) {
            this.region[st.skill] = d.region;
        } else if (d.more) {
            this.shown[d.more] = (this.shown[d.more] || 20) + 40;
        } else if (d.comp) {
            st.compositionOutput = d.comp as CompositionOutput;
            if (this.reviewOpen) {
                void this.refreshReviewPreview();
                return;
            }
        } else if (d.lcg) {
            const key = d.lcg as
                'zero' | 'fractions' | 'scripts' | 'smallcaps' | 'caps';
            st.lcg[key] = !st.lcg[key];
        } else if (d.ar) {
            st.arabic[d.ar] = !st.arabic[d.ar];
        } else if (d.main) {
            event.stopPropagation();
            const [qid, opt] = d.main.split(':');
            if (qid === 'fig') {
                const next = opt as FigureSetKey;
                if (st.lcg.def !== next) {
                    st.lcg.sets[st.lcg.def] = true;
                    st.lcg.def = next;
                    st.lcg.sets[next] = false;
                }
            } else if (qid === 'cyr_trad') {
                const c = this.ch('cyr_trad');
                const old = (c.main || 'east_slavic') as CyrillicTradKey;
                const next = opt as CyrillicTradKey;
                if (old !== next) {
                    c.alts = { ...c.alts, [old]: true };
                    delete c.alts[next];
                    c.main = next;
                }
                c.confirmed = true;
            } else {
                const c = this.ch(qid);
                if (c.main && c.main !== opt) c.alt = true;
                c.main = opt;
                c.confirmed = true;
            }
        } else if (d.incl) {
            const [qid, opt] = d.incl.split(':');
            if (qid === 'fig') {
                const f = opt as FigureSetKey;
                if (st.lcg.def !== f) st.lcg.sets[f] = !st.lcg.sets[f];
            } else if (qid === 'cyr_trad') {
                const c = this.ch('cyr_trad');
                const main = (c.main || 'east_slavic') as CyrillicTradKey;
                const t = opt as CyrillicTradKey;
                if (main !== t) {
                    c.alts = { ...c.alts, [t]: !c.alts[t] };
                }
            } else if (qid === 'polish') {
                const c = this.ch('polish');
                c.main = c.main === 'kreska' ? 'same' : 'kreska';
                c.confirmed = true;
            } else {
                const c = this.ch(qid);
                if (c.main !== opt) c.alt = !c.alt;
            }
        } else if (d.targetsConfirm) {
            delete st.onboard[`targets:${d.targetsConfirm}`];
        } else if (d.identify) {
            const [qid, opt] = d.identify.split(':');
            const commitIdentify = () => {
                if (!this.state) return;
                if (qid === 'figures') {
                    const fig = opt as FigureSetKey;
                    this.state.lcg.def = fig;
                    this.state.lcg.sets[fig] = false;
                    const paired = resolvePairedFigureSets(
                        fig,
                        this.state.inspection.parsedFeatures.figures
                    );
                    for (const f of FIGURE_SETS) {
                        if (f.s !== fig && paired[f.s] !== undefined) {
                            this.state.lcg.sets[f.s] = true;
                        }
                    }
                    this.state.appliedDef = fig;
                    this.state.inspection.hints.zero = fig;
                    delete this.state.onboard.figures;
                } else {
                    const c = this.ch(qid);
                    c.main = opt;
                    c.confirmed = true;
                    c.alt = false;
                    this.state.appliedMain[qid] = opt;
                    const q = Object.values(PAIR_QUESTIONS)
                        .flat()
                        .find((x) => x?.id === qid);
                    if (q) this.state.inspection.hints[q.hint] = opt;
                    delete this.state.onboard[qid];
                }
                this.render();
            };
            const card = el.closest<HTMLElement>('.ml-identify-card');
            if (card && !card.classList.contains('is-collapsing')) {
                // Pin current heights before collapsing so CSS transitions smoothly.
                for (const node of card.querySelectorAll<HTMLElement>(
                    '.ml-collapsible'
                )) {
                    node.style.maxHeight = `${node.scrollHeight}px`;
                }
                const pairedAfterPick =
                    qid === 'figures'
                        ? resolvePairedFigureSets(
                              opt as FigureSetKey,
                              this.state.inspection.parsedFeatures.figures
                          )
                        : {};
                for (const btn of card.querySelectorAll<HTMLElement>(
                    '.ml-identify-opt:not(.is-already-in)'
                )) {
                    const isChosen = btn === el;
                    const cardFigKey = btn.dataset.figCard as
                        FigureSetKey | undefined;
                    const isPairedIn =
                        !isChosen &&
                        Boolean(cardFigKey && pairedAfterPick[cardFigKey]);
                    btn.classList.add(
                        isChosen
                            ? 'is-chosen'
                            : isPairedIn
                              ? 'is-already-in'
                              : 'is-unchosen'
                    );
                    if (isChosen || isPairedIn) {
                        const tick = btn.querySelector('.ml-tick');
                        if (tick) {
                            tick.classList.add('on');
                            tick.textContent = '✓';
                        }
                        const inLabel = btn.querySelector(
                            '.ml-reveal-in-label'
                        );
                        if (inLabel) inLabel.textContent = 'In font';
                        if (isChosen) {
                            const right = btn.querySelector('.ml-reveal-right');
                            if (right) {
                                right.innerHTML =
                                    '<span class="ml-pill ml-pill-used">Main</span>';
                            }
                        }
                    }
                }
                void card.offsetHeight;
                card.classList.add('is-collapsing');
                window.setTimeout(commitIdentify, 270);
                return;
            }
            commitIdentify();
            return;
        } else if (d.openConvert !== undefined) {
            this.close();
            void openConvertToCounterpunchDialog();
            return;
        } else if (d.openReview !== undefined) {
            this.reviewOpen = true;
            void this.refreshReviewPreview();
            return;
        } else if (d.closeReview !== undefined) {
            this.reviewOpen = false;
            this.reviewPreview = null;
            this.reviewPreviewSeq++;
        } else if (d.closeDialog !== undefined) {
            this.close();
            return;
        } else if (d.addMissing) {
            void this.addMissingForSkill(d.addMissing as SkillKey);
            return;
        } else if (d.applyLanguages !== undefined) {
            void this.apply();
            return;
        }
        this.render();
    }

    private onContentChange(event: Event): void {
        const target = event.target as HTMLInputElement | null;
        if (!target || !this.state || !this.catalog) return;
        if (target.id === 'ml-used-only') {
            this.usedOnly = target.checked;
            this.render();
            return;
        }
        if (target.dataset.selectall) {
            const kind = target.dataset.selectall;
            const k = this.state.skill;
            const s = SKILL_BY_KEY[k];
            const q = this.search.trim().toLowerCase();
            const reg = this.region[k] || 'all';
            const visible = this.catalog.langs[s.data].filter(
                (l) =>
                    (!q ||
                        `${l.name} ${l.auto} ${l.where.join(' ')}`
                            .toLowerCase()
                            .includes(q)) &&
                    (reg === 'all' || l.regions.includes(reg))
            );
            if (kind === 'mine') {
                const remove = new Set(
                    visible
                        .filter((l) => this.state!.picks[k].includes(l.id))
                        .map((l) => l.id)
                );
                this.state.picks[k] = this.state.picks[k].filter(
                    (id) => !remove.has(id)
                );
            } else {
                const add = visible
                    .filter((l) => !this.state!.picks[k].includes(l.id))
                    .map((l) => l.id);
                this.state.picks[k] = [...this.state.picks[k], ...add];
            }
            this.render();
        }
    }

    private onContentInput(event: Event): void {
        const target = event.target as HTMLInputElement | null;
        if (!target) return;
        if (target.id === 'ml-lang-search') {
            this.search = target.value;
            const pos = target.selectionStart ?? target.value.length;
            this.render();
            const next = document.getElementById(
                'ml-lang-search'
            ) as HTMLInputElement | null;
            next?.focus();
            next?.setSelectionRange(pos, pos);
        } else if (target.id === 'ml-skill-search') {
            this.skillSearch = target.value;
            const pos = target.selectionStart ?? target.value.length;
            this.render();
            const next = document.getElementById(
                'ml-skill-search'
            ) as HTMLInputElement | null;
            next?.focus();
            next?.setSelectionRange(pos, pos);
        }
    }

    private async addMissingForSkill(k: SkillKey): Promise<void> {
        const font = window.currentFontModel;
        if (!font || !this.catalog || !this.state || this.isApplying) return;
        const missing = computeMissingLanguageChars(font, this.catalog);
        const items = missing.bySkill[k];
        const codepoints = new Set<number>();
        for (const item of items) {
            for (const cp of item.missingCodepoints) codepoints.add(cp);
        }
        if (!codepoints.size) return;
        this.isApplying = true;
        this.render();
        try {
            await addCodepointsAndNamesToFont(
                font,
                [...codepoints],
                [],
                this.state.compositionOutput,
                `Add missing ${SKILL_BY_KEY[k].name} characters`
            );
            this.state = readBackLanguagesState(font, this.catalog);
            this.state.skill = k;
            await refreshLanguageNotifications();
        } catch (error) {
            console.error('Could not add missing characters', error);
        } finally {
            this.isApplying = false;
            this.render();
        }
    }

    private async apply(): Promise<void> {
        const font = window.currentFontModel;
        if (!font || !this.catalog || !this.state || this.isApplying) return;
        this.isApplying = true;
        this.render();
        let applied = false;
        try {
            const plan = computeLanguagesPlan(this.state, this.catalog);
            if (plan.renames.size > 0) {
                font.renameGlyphs(plan.renames);
            }
            font.setPluginSetting(
                CCMP_PLUGIN_ID,
                COMPOSITION_OUTPUT_SETTING,
                this.state.compositionOutput
            );
            font.setPluginSetting(
                LANGUAGES_PLUGIN_ID,
                LANGUAGES_TARGETS_SETTING,
                {
                    level: this.state.level,
                    targets: Object.fromEntries(
                        SHIPPED_SKILLS.map((s) => [
                            s.k,
                            [...this.state!.picks[s.k]]
                        ])
                    )
                }
            );
            font.setPluginSetting(
                LANGUAGES_PLUGIN_ID,
                LANGUAGES_HINTS_SETTING,
                plan.nextHints
            );
            await addCodepointsAndNamesToFont(
                font,
                plan.requiredCodepoints,
                plan.extraGlyphNames,
                this.state.compositionOutput,
                'Manage Languages'
            );
            await refreshLanguageNotifications();
            applied = true;
        } catch (error) {
            console.error('Could not apply language changes', error);
        } finally {
            this.isApplying = false;
            if (applied) {
                this.close();
            } else {
                this.render();
            }
        }
    }
}

window.manageLanguagesDialog = new ManageLanguagesDialog();
