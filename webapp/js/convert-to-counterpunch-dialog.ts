/**
 * Convert to Counterpunch — opt-in conversions of a font that came from
 * another editor: glyph names, implicit component alignment, and
 * Counterpunch-generated OpenType features.
 */

import type { Instance as TippyInstance } from 'tippy.js';
import { Logger } from './logger';
import { runBridgeTransaction } from './bridge-transaction';
import { reportRefusedEdit } from './glyph-canvas/edit-refusal-notice';
import { attachOutcomePreviewTippy } from './tippy-utils';
import { mountModalOverlay } from './ui/confirm-dialog';
import {
    buildTakeoverPreviewHtml,
    escapeHtml,
    takeoverCounts
} from './automatic-features-takeover';
import {
    planGlyphRenamesForFont,
    type GlyphRenamePlan
} from './counterpunch-glyph-renames';
import {
    featureGeneratorEngine,
    type TakeoverPreview
} from './skills/feature-generator-engine';
import {
    planAutomaticKerningGroupsForFont,
    type FontKerningGroupPreflight,
    type KerningGroupAutoMode
} from './skills/managed-kerning-groups';
import { ccmpShellNames } from './skills/ccmp-shells';
import { skillManager } from './skills/skill-manager';

const console = new Logger('ConvertToCounterpunch');

export interface ConvertSummary {
    renamedCount?: number;
    convertedCount?: number;
    compositeCount?: number;
    kerningGroupChangeCount?: number;
    migratedKerningPairCount?: number;
    enabledManagedKerningGroups?: boolean;
    replacedFeatureCount?: number;
}

export function formatConvertToCounterpunchSummary(
    summary: ConvertSummary
): string {
    const parts: string[] = [];
    if (summary.renamedCount !== undefined) {
        parts.push(
            `Renamed ${summary.renamedCount} ${summary.renamedCount === 1 ? 'glyph' : 'glyphs'}.`
        );
    }
    if (
        summary.convertedCount !== undefined &&
        summary.compositeCount !== undefined
    ) {
        const glyphWord = summary.compositeCount === 1 ? 'glyph' : 'glyphs';
        parts.push(
            `Converted ${summary.convertedCount} of ${summary.compositeCount} composite ${glyphWord} to automatic.`
        );
    }
    if (summary.kerningGroupChangeCount !== undefined) {
        const changes = summary.kerningGroupChangeCount;
        const migrated = summary.migratedKerningPairCount ?? 0;
        if (changes > 0) {
            const groupWord = changes === 1 ? 'assignment' : 'assignments';
            const pairPart =
                migrated > 0
                    ? ` and migrated ${migrated} kerning ${migrated === 1 ? 'pair' : 'pairs'}`
                    : '';
            parts.push(
                `Updated ${changes} kerning group ${groupWord}${pairPart}.`
            );
        } else if (summary.enabledManagedKerningGroups) {
            parts.push('Enabled automatic kerning groups.');
        }
    }
    if (summary.replacedFeatureCount !== undefined) {
        parts.push(
            `Replaced ${summary.replacedFeatureCount} automatic ${summary.replacedFeatureCount === 1 ? 'feature' : 'features'}.`
        );
    }
    return parts.join(' ') || 'Nothing to convert.';
}

type OptionId = 'rename' | 'components' | 'kerningGroups' | 'features';

interface Preflights {
    rename: GlyphRenamePlan | null;
    components: {
        convertibleGlyphNames: string[];
        compositeGlyphCount: number;
    } | null;
    kerningGroups: {
        fillMissing: FontKerningGroupPreflight;
        replaceAll: FontKerningGroupPreflight;
        alreadyManaged: boolean;
    } | null;
    features: TakeoverPreview | null;
}

const COMPONENTS_EXPLANATION =
    'Glyphs.app usually does not store whether components are automatically aligned. A glyph turns automatic only when the composition engine can place every component (by anchors, as an unattached-letter ligature including kerning, or as a single non-mark component) and the result matches the existing positions and width in every drawing. Components that would move, or drawings whose advance would change, stay manual.';

function table(headers: string[], rows: string[][]): string {
    if (!rows.length) {
        return '<div class="delete-glyphs-preview-empty">No items</div>';
    }
    const head = headers.map((h) => `<th>${escapeHtml(h)}</th>`).join('');
    const body = rows
        .map(
            (row) =>
                `<tr>${row.map((cell) => `<td>${escapeHtml(cell)}</td>`).join('')}</tr>`
        )
        .join('');
    return `<table class="delete-glyphs-preview-table"><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table>`;
}

function renamePreviewHtml(plan: GlyphRenamePlan): string {
    const renamed = table(
        ['Current', 'Counterpunch'],
        [...plan.renames].map(([from, to]) => [from, to])
    );
    const skipped = plan.skipped.length
        ? `<p class="delete-glyphs-preview-legend">Skipped (${plan.skipped.length})</p>${table(
              ['Glyph', 'Target', 'Reason'],
              plan.skipped.map((s) => [s.name, s.target, s.reason])
          )}`
        : '';
    return `<div class="delete-glyphs-preview">${renamed}${skipped}</div>`;
}

function componentsPreviewHtml(
    result: NonNullable<Preflights['components']>
): string {
    const staying =
        result.compositeGlyphCount - result.convertibleGlyphNames.length;
    return `<div class="delete-glyphs-preview">
        <p class="delete-glyphs-preview-legend">${escapeHtml(COMPONENTS_EXPLANATION)}</p>
        ${table(
            ['Glyphs turning automatic'],
            result.convertibleGlyphNames.map((name) => [name])
        )}
        <p class="delete-glyphs-preview-legend">${staying} composite or already automatic glyph${staying === 1 ? '' : 's'} stay unchanged.</p>
    </div>`;
}

function kerningGroupsPreviewHtml(
    preflight: FontKerningGroupPreflight,
    mode: KerningGroupAutoMode,
    alreadyManaged: boolean
): string {
    const { plan } = preflight;
    const modeNote =
        mode === 'replace-all'
            ? 'Replaces existing groups with Counterpunch’s skill and composite groups, migrates matching kerning pairs, and turns on automatic kerning groups.'
            : 'Keeps existing kerning groups untouched, fills missing sides from writing-script skills and automatic composites, and turns on automatic kerning groups.';
    const rows = plan.changes
        .slice(0, 200)
        .map((c) => [
            c.glyph,
            c.side === 'left' ? 'LKG' : 'RKG',
            c.previousGroup ? `@${c.previousGroup}` : '—',
            c.nextGroup ? `@${c.nextGroup}` : '—'
        ]);
    const truncated =
        plan.changes.length > 200
            ? `<p class="delete-glyphs-preview-legend">Showing first 200 of ${plan.changes.length} assignments.</p>`
            : '';
    const extraParts: string[] = [];
    if (plan.keptCount > 0) {
        extraParts.push(
            `${plan.keptCount} existing side${plan.keptCount === 1 ? '' : 's'} unchanged`
        );
    }
    if (plan.migratedPairCount > 0) {
        extraParts.push(
            `${plan.migratedPairCount} kerning pair${plan.migratedPairCount === 1 ? '' : 's'} migrated`
        );
    }
    if (!alreadyManaged) {
        extraParts.push('turns on Counterpunch-managed kerning groups');
    }
    const footer = extraParts.length
        ? `<p class="delete-glyphs-preview-legend">${escapeHtml(extraParts.join(' · '))}.</p>`
        : '';
    return `<div class="delete-glyphs-preview">
        <p class="delete-glyphs-preview-legend">${escapeHtml(modeNote)}</p>
        ${table(['Glyph', 'Side', 'Current', 'Counterpunch'], rows)}
        ${truncated}
        ${footer}
    </div>`;
}

async function computePreflights(): Promise<Preflights> {
    const font = window.currentFontModel;
    const result: Preflights = {
        rename: null,
        components: null,
        kerningGroups: null,
        features: null
    };
    if (!font) {
        return result;
    }
    if (
        window.fontManager?.usesLocalSparseHydration?.() ??
        window.fontManager?.isLocalSparseFont?.()
    ) {
        await window.fontManager.hydrateAllLocalGlyphs?.();
        if (window.currentFontModel !== font) {
            return result;
        }
    }
    result.components = font.preflightManualComponentConversion();
    const [rename, features, fillMissing] = await Promise.all([
        planGlyphRenamesForFont(font).catch((error) => {
            console.warn('Rename preflight failed', error);
            return null;
        }),
        featureGeneratorEngine
            .ensureReady()
            .then(() => featureGeneratorEngine.previewTakeover())
            .catch((error) => {
                console.warn('Feature preflight failed', error);
                return null;
            }),
        planAutomaticKerningGroupsForFont(font, {
            mode: 'fill-missing'
        }).catch((error) => {
            console.warn('Kerning group preflight failed', error);
            return null;
        })
    ]);
    if (window.currentFontModel !== font) {
        return result;
    }
    result.rename = rename;
    result.features = features;
    if (fillMissing) {
        const replaceAll = await planAutomaticKerningGroupsForFont(font, {
            mode: 'replace-all',
            cachedHints: fillMissing.skillHints
        }).catch(() => null);
        if (window.currentFontModel !== font) {
            return result;
        }
        result.kerningGroups = {
            fillMissing,
            replaceAll: replaceAll ?? fillMissing,
            alreadyManaged: font.counterpunchManagesKerningGroups
        };
    }
    return result;
}

async function runConvertToCounterpunch(
    selected: ReadonlySet<OptionId>,
    kerningGroupsMode: KerningGroupAutoMode,
    expectedFont?: typeof window.currentFontModel
): Promise<void> {
    const fontModel = window.currentFontModel;
    if (!fontModel || (expectedFont && fontModel !== expectedFont)) {
        return;
    }
    const summary: ConvertSummary = {};
    try {
        if (
            window.fontManager?.usesLocalSparseHydration?.() ??
            window.fontManager?.isLocalSparseFont?.()
        ) {
            await window.fontManager.hydrateAllLocalGlyphs?.();
        }
        if (selected.has('features')) {
            await featureGeneratorEngine.ensureReady();
        }
        if (selected.has('kerningGroups')) {
            await skillManager.ensureReady();
        }
        if (window.currentFontModel !== fontModel) {
            return;
        }
        const renames =
            selected.has('rename') && fontModel
                ? (await planGlyphRenamesForFont(fontModel)).renames
                : null;
        if (window.currentFontModel !== fontModel) {
            return;
        }
        // Compute post-rename skill hints ahead of the sync bridge transaction.
        let kerningSkillHints: Record<
            string,
            { left?: string; right?: string }
        > = {};
        if (selected.has('kerningGroups')) {
            const inputs = (fontModel.glyphs || []).map((g) => ({
                name: renames?.get(g.name) ?? g.name,
                codepoints: g.codepoints,
                category:
                    typeof g.category === 'string' ? g.category : undefined
            }));
            kerningSkillHints = await skillManager
                .kerningGroups(inputs)
                .catch(() => ({}));
            if (window.currentFontModel !== fontModel) {
                return;
            }
        }

        runBridgeTransaction(
            window.patchSyncEngine,
            'Convert to Counterpunch',
            null,
            {
                compileChangeSource: 'model-edit',
                compileEditType: null
            },
            () => {
                // Rename first so components, kerning groups, and generators see final names.
                if (renames) {
                    if (renames.size) {
                        fontModel.renameGlyphs(renames);
                    }
                    summary.renamedCount = renames.size;
                }
                if (selected.has('components')) {
                    const result =
                        fontModel.convertMatchingManualComponentsToAutomatic({
                            assignKerningGroups: false
                        });
                    summary.convertedCount = result.convertedGlyphNames.size;
                    summary.compositeCount = result.compositeGlyphCount;
                }
                if (selected.has('kerningGroups')) {
                    const wasManaged =
                        fontModel.counterpunchManagesKerningGroups;
                    const plan = fontModel.applyAutomaticKerningGroups(
                        kerningSkillHints,
                        {
                            mode: kerningGroupsMode,
                            skipGlyphs: ccmpShellNames(fontModel.features),
                            enableManaged: true
                        }
                    );
                    summary.kerningGroupChangeCount = plan.changes.length;
                    summary.migratedKerningPairCount = plan.migratedPairCount;
                    summary.enabledManagedKerningGroups = !wasManaged;
                }
                if (selected.has('features')) {
                    const preview = featureGeneratorEngine.previewTakeover();
                    fontModel.setCounterpunchManagesFeatures(true);
                    if (preview && featureGeneratorEngine.applyTakeover()) {
                        summary.replacedFeatureCount = preview.removed.length;
                    }
                }
                console.log(formatConvertToCounterpunchSummary(summary));
            }
        );
    } catch (error) {
        if (window.currentFontModel === fontModel) {
            reportRefusedEdit(error);
        }
        return;
    }

    void window.glyphCanvas?.outlineEditor?.fetchDrawingData?.(true);
    window.glyphCanvas?.updatePropertyPanel?.();
    window.glyphCanvas?.render?.();
    window.glyphOverviewInstance?.updatePropertyPanel?.();

    await window.showSystemNotification('Convert to Counterpunch', {
        body: formatConvertToCounterpunchSummary(summary),
        tag: 'convert-to-counterpunch'
    });
}

const OPTION_ROWS: Array<{
    id: OptionId;
    title: string;
    description: string;
    checked: boolean;
}> = [
    {
        id: 'rename',
        title: 'Rename glyphs',
        description:
            'Give encoded glyphs Counterpunch names, normalize OpenType feature suffixes (such as .locl, .smcp, or .tnum), and fix legacy names such as fathatan-ar.',
        checked: true
    },
    {
        id: 'components',
        title: 'Automatic components',
        description:
            'Mark components automatic where Counterpunch already places them exactly as they are.',
        checked: true
    },
    {
        id: 'kerningGroups',
        title: 'Automatic kerning groups',
        description:
            'Assign kerning groups from writing-script skills and automatic composites, and let Counterpunch keep them up to date.',
        checked: true
    },
    {
        id: 'features',
        title: 'Automatic OpenType features and classes',
        description:
            'Remove features and classes marked automatic and replace them with those generated by Counterpunch, which keeps them up to date.',
        checked: true
    }
];

const OPTIONS_STORAGE_KEY = 'convertToCounterpunchOptions';

interface SavedConvertOptions {
    rename?: boolean;
    components?: boolean;
    kerningGroups?: boolean;
    kerningGroupsMode?: KerningGroupAutoMode;
    features?: boolean;
}

function loadSavedOptions(): SavedConvertOptions {
    try {
        const parsed: unknown = JSON.parse(
            localStorage.getItem(OPTIONS_STORAGE_KEY) || '{}'
        );
        if (!parsed || typeof parsed !== 'object') {
            return {};
        }
        const rec = parsed as Record<string, unknown>;
        const saved: SavedConvertOptions = {};
        for (const row of OPTION_ROWS) {
            const value = rec[row.id];
            if (typeof value === 'boolean') {
                saved[row.id] = value;
            }
        }
        if (
            rec.kerningGroupsMode === 'fill-missing' ||
            rec.kerningGroupsMode === 'replace-all'
        ) {
            saved.kerningGroupsMode = rec.kerningGroupsMode;
        }
        return saved;
    } catch {
        return {};
    }
}

function saveOptions(options: SavedConvertOptions): void {
    try {
        localStorage.setItem(OPTIONS_STORAGE_KEY, JSON.stringify(options));
    } catch {
        // Storage unavailable: the choice just is not remembered.
    }
}

let radioGroupCounter = 0;

export function openConvertToCounterpunchDialog(): void {
    const fontBefore = window.currentFontModel;
    if (!window.fontManager?.currentFont || !fontBefore) {
        return;
    }

    const saved = loadSavedOptions();
    const initialKgMode: KerningGroupAutoMode =
        saved.kerningGroupsMode ?? 'fill-missing';
    const kgRadioName = `convert-kg-mode-${++radioGroupCounter}`;

    const rowsHtml = OPTION_ROWS.map((row) => ({
        ...row,
        checked: saved[row.id] ?? row.checked
    }))
        .map((row) => {
            const modeRadios =
                row.id === 'kerningGroups'
                    ? `<div class="convert-kg-modes" data-kg-modes>
                        <label class="convert-kg-mode-option">
                            <input type="radio" name="${kgRadioName}" value="fill-missing" ${initialKgMode === 'fill-missing' ? 'checked' : ''} disabled />
                            <span>Fill missing groups only <span class="convert-kg-mode-hint">(keeps existing groups)</span></span>
                        </label>
                        <label class="convert-kg-mode-option">
                            <input type="radio" name="${kgRadioName}" value="replace-all" ${initialKgMode === 'replace-all' ? 'checked' : ''} disabled />
                            <span>Replace existing groups <span class="convert-kg-mode-hint">(migrates kerning pairs)</span></span>
                        </label>
                    </div>`
                    : '';
            return `
        <div class="confirm-dialog-option-row" data-row="${row.id}">
            <div class="confirm-dialog-option-body">
                <label class="confirm-dialog-option">
                    <input type="checkbox" data-option="${row.id}" ${row.checked ? 'checked' : ''} disabled />
                    <span class="confirm-dialog-option-text">
                        <span class="confirm-dialog-option-title">${escapeHtml(row.title)}</span>
                        <span class="confirm-dialog-option-description">${escapeHtml(row.description)}</span>
                        <span class="confirm-dialog-option-count" data-count="${row.id}">Checking…</span>
                    </span>
                </label>
                ${modeRadios}
            </div>
            <button type="button" class="confirm-dialog-info-btn material-symbols-outlined" data-preview="${row.id}" aria-label="Preview ${escapeHtml(row.title)}" hidden>info</button>
        </div>`;
        })
        .join('');

    const tippies = new Map<OptionId, TippyInstance>();
    const { overlay, close } = mountModalOverlay({
        zIndex: '10002',
        innerHTML: `
        <div class="info-popup confirm-dialog">
            <div class="info-popup-header">
                <h3>Convert to Counterpunch</h3>
                <button type="button" class="info-popup-close confirm-dialog-close-btn" aria-label="Cancel">
                    <span class="material-symbols-outlined">close</span>
                </button>
            </div>
            <div class="info-popup-content confirm-dialog-content">
                <p>Choose what to convert. Everything happens in one undo step.</p>
                <div class="confirm-dialog-options">${rowsHtml}</div>
                <div class="confirm-dialog-actions">
                    <button type="button" class="dialog-button" data-action="cancel">Cancel</button>
                    <button type="button" class="dialog-button dialog-button-primary" data-action="convert" disabled>Convert</button>
                </div>
            </div>
        </div>
    `,
        onCleanup: () => {
            for (const instance of tippies.values()) {
                instance.destroy();
            }
            tippies.clear();
        },
        onDismiss: () => {}
    });

    const checkbox = (id: OptionId) =>
        overlay.querySelector(
            `[data-option="${id}"]`
        ) as HTMLInputElement | null;
    const kgRadios = () =>
        Array.from(
            overlay.querySelectorAll(`input[name="${kgRadioName}"]`)
        ) as HTMLInputElement[];
    const selectedKgMode = (): KerningGroupAutoMode => {
        const checked = kgRadios().find((r) => r.checked);
        return checked?.value === 'replace-all'
            ? 'replace-all'
            : 'fill-missing';
    };
    const convertButton = overlay.querySelector(
        '[data-action="convert"]'
    ) as HTMLButtonElement;

    function selected(): Set<OptionId> {
        return new Set(
            OPTION_ROWS.filter((row) => checkbox(row.id)?.checked).map(
                (row) => row.id
            )
        );
    }

    function rememberChoices() {
        // A disabled row has nothing to convert here; keep its saved choice.
        const choice = (id: OptionId): boolean => {
            const box = checkbox(id);
            if (!box || box.disabled) {
                return (
                    saved[id] ?? OPTION_ROWS.find((r) => r.id === id)!.checked
                );
            }
            return box.checked;
        };
        const next: SavedConvertOptions = {
            rename: choice('rename'),
            components: choice('components'),
            kerningGroups: choice('kerningGroups'),
            kerningGroupsMode: selectedKgMode(),
            features: choice('features')
        };
        Object.assign(saved, next);
        saveOptions(next);
    }

    function syncKgRadiosEnabled(preflightReady: boolean) {
        const kgBox = checkbox('kerningGroups');
        const enabled =
            preflightReady &&
            Boolean(kgBox && !kgBox.disabled && kgBox.checked);
        for (const radio of kgRadios()) {
            radio.disabled = !enabled;
        }
    }

    function refreshConvertEnabled() {
        convertButton.disabled = selected().size === 0;
    }

    function fillRow(
        id: OptionId,
        count: number,
        label: string,
        previewHtml: string
    ) {
        const box = checkbox(id);
        const countEl = overlay.querySelector(`[data-count="${id}"]`);
        const info = overlay.querySelector(
            `[data-preview="${id}"]`
        ) as HTMLElement | null;
        if (!box || !countEl) {
            return;
        }
        countEl.textContent = count === 0 ? 'Nothing to convert' : label;
        if (count === 0) {
            box.checked = false;
            box.disabled = true;
        } else {
            box.disabled = false;
        }
        if (info) {
            info.hidden = false;
            const prev = tippies.get(id);
            if (prev) {
                prev.setContent(previewHtml);
            } else {
                tippies.set(id, attachOutcomePreviewTippy(info, previewHtml));
            }
        }
    }

    let cachedKgPreflight: Preflights['kerningGroups'] = null;

    function updateKerningGroupsRow() {
        if (!cachedKgPreflight) {
            fillRow('kerningGroups', 0, '', '');
            syncKgRadiosEnabled(false);
            return;
        }
        const mode = selectedKgMode();
        const active =
            mode === 'replace-all'
                ? cachedKgPreflight.replaceAll
                : cachedKgPreflight.fillMissing;
        const changes = active.plan.changes.length;
        const migrated = active.plan.migratedPairCount;
        const enablesManaged = !cachedKgPreflight.alreadyManaged;
        const actionableCount = changes + (enablesManaged ? 1 : 0);
        let label = '';
        if (changes > 0) {
            label = `${changes} ${changes === 1 ? 'assignment' : 'assignments'}`;
            if (migrated > 0) {
                label += `, ${migrated} ${migrated === 1 ? 'pair' : 'pairs'} migrated`;
            }
        } else if (enablesManaged) {
            label = 'Enable automatic management (all groups already set)';
        }
        fillRow(
            'kerningGroups',
            actionableCount,
            label,
            kerningGroupsPreviewHtml(
                active,
                mode,
                cachedKgPreflight.alreadyManaged
            )
        );
        syncKgRadiosEnabled(true);
    }

    function convert() {
        const chosen = selected();
        const kgMode = selectedKgMode();
        close();
        if (window.currentFontModel !== fontBefore) {
            return;
        }
        void runConvertToCounterpunch(chosen, kgMode, fontBefore);
    }

    void computePreflights()
        .then((pre) => {
            if (!overlay.isConnected) {
                return;
            }
            if (window.currentFontModel !== fontBefore) {
                close();
                return;
            }
            if (pre.rename) {
                fillRow(
                    'rename',
                    pre.rename.renames.size,
                    `${pre.rename.renames.size} to rename`,
                    renamePreviewHtml(pre.rename)
                );
            } else {
                fillRow('rename', 0, '', '');
            }
            if (pre.components) {
                const n = pre.components.convertibleGlyphNames.length;
                fillRow(
                    'components',
                    n,
                    `${n} of ${pre.components.compositeGlyphCount} composites`,
                    componentsPreviewHtml(pre.components)
                );
            } else {
                fillRow('components', 0, '', '');
            }
            cachedKgPreflight = pre.kerningGroups;
            updateKerningGroupsRow();
            if (pre.features) {
                const counts = takeoverCounts(pre.features);
                fillRow(
                    'features',
                    counts.removed + counts.generated,
                    counts.summary,
                    buildTakeoverPreviewHtml(pre.features)
                );
            } else {
                fillRow('features', 0, '', '');
            }
            refreshConvertEnabled();
            convertButton.focus();
        })
        .catch((error) => {
            console.error('Convert to Counterpunch preflight failed', error);
            if (!overlay.isConnected) {
                return;
            }
            close();
            if (window.currentFontModel === fontBefore) {
                reportRefusedEdit(error);
            }
        });

    overlay.addEventListener('change', (event) => {
        const target = event.target as HTMLInputElement | null;
        if (
            target?.name === kgRadioName ||
            target?.dataset.option === 'kerningGroups'
        ) {
            updateKerningGroupsRow();
        }
        rememberChoices();
        refreshConvertEnabled();
    });

    overlay.querySelectorAll('[data-action]').forEach((btn) => {
        btn.addEventListener('click', () => {
            const action = (btn as HTMLElement).dataset.action;
            if (action === 'convert') {
                convert();
                return;
            }
            close();
        });
    });
}
