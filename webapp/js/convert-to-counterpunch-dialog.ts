/**
 * Convert to Counterpunch — opt-in conversions of a font that came from
 * another editor: glyph names, implicit component alignment, automatic
 * kerning groups, and Counterpunch-generated OpenType features.
 *
 * Runs the pure-Rust `convert_to_counterpunch` pipeline on an O(1) CoW clone
 * of the font to preview exact changes in the visual Font Diff viewer,
 * recalculating whenever options change.
 */

import { Logger } from './logger';
import { runBridgeTransaction } from './bridge-transaction';
import { glyphDataIndex } from './glyph-data';
import { reportRefusedEdit } from './glyph-canvas/edit-refusal-notice';
import { beginLoadingCursor, endLoadingCursor } from './loading-cursor';
import { mountModalOverlay } from './ui/confirm-dialog';
import { escapeHtml } from './ui/escape-html';
import {
    computeFontDiff,
    formatFontDiffBriefSummary,
    resolveDrawingShapesOnDemand,
    type FontDiff
} from './font-diff/font-diff-model';
import {
    mountFontDiffView,
    type FontDiffCategory
} from './ui/font-diff-panel/font-diff-panel';
import {
    closeRustDoc,
    copyRustDoc,
    getRustDocRevision,
    restoreRustDocFromHandle,
    retainRustDocHandle,
    runRustApplyFeatureTakeover,
    runRustConvertToCounterpunch,
    runRustGlyphFeatureSnapshot,
    runRustPlanCounterpunchGlyphRenames,
    type RustConvertToCounterpunchResult,
    type RustGeneratedFeatureBatch,
    type RustSkillKerningGroupHint
} from './rust-doc-store';
import type { SyntheticChangeOperation } from './python-post-execution';
import { featureGeneratorEngine } from './skills/feature-generator-engine';
import { extractKerningFeatureRoles } from './skills/feature-code-reader';
import type { KerningGroupAutoMode } from './skills/managed-kerning-groups';
import {
    skillManager,
    type SkillKerningGlyphInput
} from './skills/skill-manager';

const console = new Logger('ConvertToCounterpunch');

export interface ConvertSummary {
    renamedCount?: number;
    convertedCount?: number;
    compositeCount?: number;
    kerningGroupChangeCount?: number;
    migratedKerningPairCount?: number;
    preservedKerningExceptionCount?: number;
    excludedTabularKerningCount?: number;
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
        const exceptions = summary.preservedKerningExceptionCount ?? 0;
        const ungroupedTabular = summary.excludedTabularKerningCount ?? 0;
        if (changes > 0) {
            const groupWord = changes === 1 ? 'assignment' : 'assignments';
            const details: string[] = [];
            if (migrated > 0) {
                details.push(
                    `migrated ${migrated} kerning ${migrated === 1 ? 'pair' : 'pairs'}`
                );
            }
            if (exceptions > 0) {
                details.push(
                    `preserved ${exceptions} conflict ${exceptions === 1 ? 'exception' : 'exceptions'}`
                );
            }
            if (ungroupedTabular > 0) {
                details.push(
                    `ungrouped ${ungroupedTabular} tabular ${ungroupedTabular === 1 ? 'glyph' : 'glyphs'}`
                );
            }
            const detailText =
                details.length === 0
                    ? ''
                    : details.length === 1
                      ? ` and ${details[0]}`
                      : `, ${details.slice(0, -1).join(', ')}, and ${details[details.length - 1]}`;
            parts.push(
                `Updated ${changes} kerning group ${groupWord}${detailText}.`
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
            'Give encoded glyphs Counterpunch names, normalize OpenType feature suffixes, and fix legacy names.',
        checked: true
    },
    {
        id: 'components',
        title: 'Automatic components',
        description:
            'Mark components automatic where Counterpunch already places them identically.',
        checked: true
    },
    {
        id: 'kerningGroups',
        title: 'Automatic kerning groups',
        description:
            'Assign kerning groups from writing-script skills and automatic composites.',
        checked: true
    },
    {
        id: 'features',
        title: 'Automatic OpenType features',
        description:
            'Replace automatic features and classes with Counterpunch-generated ones.',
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

/** Yield one paint frame so the custom loading cursor paints before synchronous Rust/WASM work. */
function nextPaintFrame(): Promise<void> {
    if (
        typeof requestAnimationFrame !== 'function' ||
        (typeof navigator !== 'undefined' && /jsdom/i.test(navigator.userAgent))
    ) {
        return Promise.resolve();
    }
    return new Promise((resolve) => {
        requestAnimationFrame(() => {
            setTimeout(resolve, 0);
        });
    });
}

async function withVisibleLoadingCursor<T>(work: () => Promise<T>): Promise<T> {
    beginLoadingCursor();
    try {
        await nextPaintFrame();
        return await work();
    } finally {
        endLoadingCursor();
    }
}

function buildCodepointNamesForHandle(handle: number): Record<string, string> {
    const rows = runRustGlyphFeatureSnapshot(handle) ?? [];
    const map: Record<string, string> = {};
    for (const row of rows) {
        if (row.codepoints.length === 1) {
            const cp = row.codepoints[0]!;
            const name = glyphDataIndex.getGlyphDataForUnicode([
                cp
            ])?.glyph_name;
            if (name) {
                map[String(cp)] = name;
            }
        }
        // Also populate uniXXXX tokens used in ligature names.
        for (const token of row.name.split('.')[0]!.split('_')) {
            const match = /^uni([0-9A-Fa-f]{4,6})$/.exec(token);
            if (!match) continue;
            const cp = Number.parseInt(match[1]!, 16);
            if (!map[String(cp)]) {
                const name = glyphDataIndex.getGlyphDataForUnicode([
                    cp
                ])?.glyph_name;
                if (name) map[String(cp)] = name;
            }
        }
    }
    return map;
}

interface SessionSkillCache {
    codepointNames: Record<string, string>;
    extraRenames: Record<string, string>;
    kerningHintsByRenamed: Map<
        boolean,
        Record<string, RustSkillKerningGroupHint>
    >;
    featureBatchesByRenamed: Map<boolean, RustGeneratedFeatureBatch[]>;
    plannedRenamesMap: Map<string, string>;
}

interface SpeculativePreview {
    cloneHandle: number;
    /** Keeps `FinalizationRegistry` from closing `cloneHandle` while the dialog is open. */
    cloneLifetimeToken: object;
    baseRevision: number;
    selected: Set<OptionId>;
    kerningGroupsMode: KerningGroupAutoMode;
    result: RustConvertToCounterpunchResult;
    featureBatches: RustGeneratedFeatureBatch[];
    kerningHints: Record<string, RustSkillKerningGroupHint>;
    diff: FontDiff;
}

function buildConvertSummary(
    selected: ReadonlySet<OptionId>,
    result: RustConvertToCounterpunchResult
): ConvertSummary {
    const summary: ConvertSummary = {};
    if (selected.has('rename')) {
        summary.renamedCount = result.renamed.length;
    }
    if (selected.has('components')) {
        summary.convertedCount = result.convertedGlyphNames.length;
        summary.compositeCount = result.compositeGlyphCount;
    }
    if (selected.has('kerningGroups')) {
        summary.kerningGroupChangeCount = result.kerningGroupChangeCount;
        summary.migratedKerningPairCount = result.migratedKerningPairCount;
        summary.preservedKerningExceptionCount =
            result.preservedKerningExceptionCount ?? 0;
        summary.excludedTabularKerningCount =
            result.excludedTabularKerningCount ?? 0;
        summary.enabledManagedKerningGroups =
            result.enabledManagedKerningGroups;
    }
    if (selected.has('features')) {
        summary.replacedFeatureCount = result.removedFeatureCount;
    }
    return summary;
}

async function prepareSessionSkillCache(
    liveHandle: number
): Promise<SessionSkillCache> {
    await Promise.all([
        glyphDataIndex.ensureReady(),
        skillManager.ensureReady().catch(() => undefined),
        featureGeneratorEngine.ensureReady().catch(() => undefined)
    ]);
    const codepointNames = buildCodepointNamesForHandle(liveHandle);
    const rows = runRustGlyphFeatureSnapshot(liveHandle) ?? [];
    const basePlan = runRustPlanCounterpunchGlyphRenames(
        liveHandle,
        codepointNames,
        {}
    );
    const baseRenamesObj: Record<string, string> = {};
    for (const [from, to] of basePlan?.renames ?? []) {
        baseRenamesObj[from] = to;
    }
    let extraRenames: Record<string, string> = {};
    try {
        extraRenames = await skillManager.renameSuggestions(
            rows.map((r) => ({
                name: r.name,
                codepoints: r.codepoints,
                components: r.components
            })),
            baseRenamesObj
        );
    } catch {
        // Optional skill hook unavailable.
    }
    const finalPlan = runRustPlanCounterpunchGlyphRenames(
        liveHandle,
        codepointNames,
        extraRenames
    );
    const plannedRenamesMap = new Map<string, string>(finalPlan?.renames ?? []);
    return {
        codepointNames,
        extraRenames,
        kerningHintsByRenamed: new Map(),
        featureBatchesByRenamed: new Map(),
        plannedRenamesMap
    };
}

async function runSpeculativeConversion(
    liveHandle: number,
    liveFont: NonNullable<typeof window.currentFontModel>,
    selected: Set<OptionId>,
    kerningGroupsMode: KerningGroupAutoMode,
    cache: SessionSkillCache
): Promise<SpeculativePreview> {
    const willRename =
        selected.has('rename') && cache.plannedRenamesMap.size > 0;

    let kerningHints: Record<string, RustSkillKerningGroupHint> = {};
    if (selected.has('kerningGroups')) {
        const cached = cache.kerningHintsByRenamed.get(willRename);
        if (cached) {
            kerningHints = cached;
        } else {
            const rows = runRustGlyphFeatureSnapshot(liveHandle) ?? [];
            const rawHints = liveFont.getPluginSetting?.(
                'space.counterpunch.languages',
                'standin_hints'
            );
            const defaultZeroHint =
                rawHints &&
                typeof rawHints === 'object' &&
                !Array.isArray(rawHints) &&
                typeof (rawHints as Record<string, unknown>).zero === 'string'
                    ? ((rawHints as Record<string, unknown>).zero as string)
                    : null;
            // Read OpenType feature roles from the PRE-conversion features so
            // non-standard names (e.g. `capHyphen`, `zero.tnum`, un-suffixed
            // tabular `0–9`) are classified before automatic feature takeover.
            const rolesByOldName = extractKerningFeatureRoles(
                liveFont.features,
                { defaultZeroHint }
            );
            const inputs: SkillKerningGlyphInput[] = rows.map((r) => {
                const name = willRename
                    ? (cache.plannedRenamesMap.get(r.name) ?? r.name)
                    : r.name;
                const role = rolesByOldName.get(r.name);
                const item: SkillKerningGlyphInput = {
                    name,
                    codepoints: r.codepoints,
                    category: r.category
                };
                if (role?.tabular) item.tabular = true;
                if (role?.features?.length) item.features = role.features;
                if (role?.featureSource) {
                    item.featureSource = willRename
                        ? (cache.plannedRenamesMap.get(role.featureSource) ??
                          role.featureSource)
                        : role.featureSource;
                }
                return item;
            });
            kerningHints = await skillManager
                .kerningGroups(inputs)
                .catch(() => ({}));
            cache.kerningHintsByRenamed.set(willRename, kerningHints);
        }
    }

    const baseRevision = getRustDocRevision(liveHandle);
    const cloneHandle = copyRustDoc(liveHandle);
    const cloneLifetimeToken = retainRustDocHandle(cloneHandle);
    try {
        const result = runRustConvertToCounterpunch(
            cloneHandle,
            {
                renameGlyphs: selected.has('rename'),
                automaticComponents: selected.has('components'),
                automaticKerningGroups: selected.has('kerningGroups'),
                kerningGroupsMode,
                automaticFeatures: false
            },
            {
                codepointNames: cache.codepointNames,
                extraRenames: cache.extraRenames,
                kerningSkillHints: kerningHints
            }
        );
        if (!result) {
            throw new Error(
                'Convert to Counterpunch failed: Rust backend unavailable.'
            );
        }

        let featureBatches: RustGeneratedFeatureBatch[] = [];
        if (selected.has('features')) {
            const cachedBatches = cache.featureBatchesByRenamed.get(willRename);
            if (cachedBatches) {
                featureBatches = cachedBatches;
            } else {
                const generated =
                    featureGeneratorEngine.generateBatchesForHandle(
                        cloneHandle
                    );
                featureBatches = generated.batches;
                cache.featureBatchesByRenamed.set(willRename, featureBatches);
            }
            const takeover = runRustApplyFeatureTakeover(
                cloneHandle,
                featureBatches
            );
            if (takeover) {
                result.removedFeatureCount = takeover.removedCount;
                result.keptFeatureCount = takeover.keptCount;
                result.generatedFeatureCount = takeover.generatedCount;
            }
        }

        const diff = computeFontDiff(liveHandle, cloneHandle, {
            renamedGlyphs: result.renamed,
            deferShapes: true
        });

        return {
            cloneHandle,
            cloneLifetimeToken,
            baseRevision,
            selected: new Set(selected),
            kerningGroupsMode,
            result,
            featureBatches,
            kerningHints,
            diff
        };
    } catch (error) {
        closeRustDoc(cloneHandle);
        throw error;
    }
}

/**
 * Filter diff operations so glyph renames go through `bridge.renameGlyphs`
 * (preserving cloud Y.Doc glyph IDs), while any additional edits to renamed
 * glyphs apply as `set` operations on their new names.
 */
function partitionOperationsForBridgeCommit(
    operations: readonly SyntheticChangeOperation[],
    renamed: ReadonlyArray<[string, string]>
): {
    glyphRenames: Array<{ oldName: string; newName: string }>;
    syntheticOps: SyntheticChangeOperation[];
} {
    if (renamed.length === 0) {
        return { glyphRenames: [], syntheticOps: [...operations] };
    }
    const oldToNew = new Map<string, string>(renamed);
    const newToOld = new Map<string, string>(
        renamed.map(([oldName, newName]) => [newName, oldName])
    );
    const removedByName = new Map<string, SyntheticChangeOperation>();
    for (const op of operations) {
        if (
            op.op === 'remove' &&
            op.path.length === 2 &&
            op.path[0] === 'glyphs' &&
            typeof op.path[1] === 'string' &&
            oldToNew.has(op.path[1])
        ) {
            removedByName.set(op.path[1], op);
        }
    }

    const syntheticOps: SyntheticChangeOperation[] = [];
    for (const op of operations) {
        if (
            op.path.length === 2 &&
            op.path[0] === 'glyphs' &&
            typeof op.path[1] === 'string'
        ) {
            const gname = op.path[1];
            if (op.op === 'remove' && oldToNew.has(gname)) {
                continue;
            }
            if (op.op === 'add' && newToOld.has(gname)) {
                const oldName = newToOld.get(gname)!;
                const oldRec = removedByName.get(oldName)?.oldValue;
                syntheticOps.push({
                    ...op,
                    op: 'set',
                    oldValue: oldRec,
                    newValue: op.newValue
                });
                continue;
            }
        }
        if (op.path.length === 1 && op.path[0] === 'glyphOrder') {
            continue;
        }
        syntheticOps.push(op);
    }

    return {
        glyphRenames: renamed.map(([oldName, newName]) => ({
            oldName,
            newName
        })),
        syntheticOps
    };
}

async function ensureConvertibleFontReady(
    fontModel: NonNullable<typeof window.currentFontModel>
): Promise<void> {
    if (
        window.fontManager?.usesLocalSparseHydration?.() ??
        window.fontManager?.isLocalSparseFont?.()
    ) {
        await window.fontManager.hydrateAllLocalGlyphs?.();
    }

    const bridge = window.patchSyncEngine;
    if (bridge) {
        if (typeof bridge.assertLocalWriteAllowed === 'function') {
            bridge.assertLocalWriteAllowed('Convert to Counterpunch');
        } else if (bridge.isReadOnly?.()) {
            throw new Error(
                'This font is read-only and cannot be converted right now.'
            );
        }
    }

    const gate = fontModel.getStationTopologyGate?.();
    if (gate && !gate.allowed) {
        throw new Error(
            gate.reason ||
                'Convert to Counterpunch requires all glyphs to be loaded.'
        );
    }

    if (
        bridge?.hasSparseWorkingSet?.() &&
        typeof fontModel.getStationTopologyGate !== 'function'
    ) {
        const catalogIds = bridge.listLiveCatalogGlyphIds?.() ?? [];
        const hasMissing = catalogIds.some(
            (glyphId) =>
                bridge.hasResidentGlyphDocument?.(`glyph:${glyphId}`) === false
        );
        if (hasMissing) {
            throw new Error(
                'Convert to Counterpunch requires all cloud glyphs to be loaded.'
            );
        }
    }
}

export async function commitPreviewToLiveFont(
    preview: SpeculativePreview,
    cache: SessionSkillCache,
    expectedFont: NonNullable<typeof window.currentFontModel>
): Promise<void> {
    await withVisibleLoadingCursor(async () => {
        const fontModel = window.currentFontModel;
        if (!fontModel || fontModel !== expectedFont) {
            return;
        }
        try {
            await ensureConvertibleFontReady(fontModel);
        } catch (error) {
            if (window.currentFontModel === fontModel) {
                reportRefusedEdit(error);
            }
            return;
        }
        if (window.currentFontModel !== fontModel) {
            return;
        }
        const liveHandle = fontModel.docHandle;
        if (liveHandle <= 0 || preview.diff.isEmpty) {
            return;
        }

        const bridge = window.patchSyncEngine;
        const preCommitHandle = copyRustDoc(liveHandle);
        if (preCommitHandle <= 0) {
            if (window.currentFontModel === fontModel) {
                reportRefusedEdit(
                    new Error(
                        'Failed to snapshot font before Convert to Counterpunch.'
                    )
                );
            }
            return;
        }

        let mutatedLive = false;
        let summary: ConvertSummary = buildConvertSummary(
            preview.selected,
            preview.result
        );

        try {
            runBridgeTransaction(
                bridge,
                'Convert to Counterpunch',
                null,
                {
                    compileChangeSource: 'model-edit',
                    compileEditType: null
                },
                () => {
                    // Execute the exact same pure-Rust conversion on liveHandle.
                    mutatedLive = true;
                    const liveResult = fontModel.convertToCounterpunch(
                        {
                            renameGlyphs: preview.selected.has('rename'),
                            automaticComponents:
                                preview.selected.has('components'),
                            automaticKerningGroups:
                                preview.selected.has('kerningGroups'),
                            kerningGroupsMode: preview.kerningGroupsMode,
                            automaticFeatures: false
                        },
                        {
                            codepointNames: cache.codepointNames,
                            extraRenames: cache.extraRenames,
                            kerningSkillHints: preview.kerningHints
                        }
                    );
                    if (preview.selected.has('features')) {
                        const takeover = runRustApplyFeatureTakeover(
                            liveHandle,
                            preview.featureBatches
                        );
                        if (takeover) {
                            liveResult.removedFeatureCount =
                                takeover.removedCount;
                            liveResult.keptFeatureCount = takeover.keptCount;
                            liveResult.generatedFeatureCount =
                                takeover.generatedCount;
                        }
                    }

                    summary = buildConvertSummary(preview.selected, liveResult);

                    if (bridge) {
                        const liveDiff = computeFontDiff(
                            preCommitHandle,
                            liveHandle,
                            {
                                renamedGlyphs: liveResult.renamed,
                                deferShapes: true
                            }
                        );
                        if (!liveDiff.isEmpty) {
                            const { glyphRenames, syntheticOps } =
                                partitionOperationsForBridgeCommit(
                                    liveDiff.operations,
                                    liveResult.renamed
                                );
                            if (glyphRenames.length > 0) {
                                bridge.renameGlyphs(
                                    glyphRenames,
                                    'Convert to Counterpunch'
                                );
                            }
                            if (syntheticOps.length > 0) {
                                bridge.applySyntheticChangeSet(
                                    'Convert to Counterpunch',
                                    syntheticOps,
                                    {
                                        ignoreRecordingSuppression: true,
                                        compileChangeSource: 'model-edit',
                                        compileEditType: null
                                    }
                                );
                            }
                        }
                    }
                    if (preview.selected.has('features')) {
                        window.dispatchEvent(
                            new CustomEvent('generatedFeaturesChanged')
                        );
                    }
                    console.log(formatConvertToCounterpunchSummary(summary));
                }
            );
        } catch (error) {
            if (mutatedLive) {
                try {
                    restoreRustDocFromHandle(liveHandle, preCommitHandle);
                } catch (restoreError) {
                    console.error(
                        'Failed to restore font after failed Convert to Counterpunch',
                        restoreError
                    );
                }
                const mutableFont = fontModel as unknown as {
                    _glyphWrappers?: unknown;
                    invalidateGlyphNameIndex?: () => void;
                    invalidateReverseComponentIndex?: () => void;
                };
                mutableFont._glyphWrappers = null;
                mutableFont.invalidateGlyphNameIndex?.();
                mutableFont.invalidateReverseComponentIndex?.();
            }
            if (window.currentFontModel === fontModel) {
                reportRefusedEdit(error);
            }
            return;
        } finally {
            closeRustDoc(preCommitHandle);
        }

        void window.glyphCanvas?.outlineEditor?.fetchDrawingData?.(true);
        window.glyphCanvas?.updatePropertyPanel?.();
        window.glyphCanvas?.render?.();
        window.glyphOverviewInstance?.updatePropertyPanel?.();

        await window.showSystemNotification?.('Convert to Counterpunch', {
            body: formatConvertToCounterpunchSummary(summary),
            tag: 'convert-to-counterpunch'
        });
    });
}

let radioGroupCounter = 0;

export function openConvertToCounterpunchDialog(): void {
    const rawFont = window.currentFontModel;
    if (!window.fontManager?.currentFont || !rawFont) {
        return;
    }
    const fontBefore = rawFont;

    const saved = loadSavedOptions();
    const initialKgMode: KerningGroupAutoMode =
        saved.kerningGroupsMode ?? 'fill-missing';
    const kgRadioName = `convert-kg-mode-${++radioGroupCounter}`;

    const rowsHtml = OPTION_ROWS.map((row) => ({
        ...row,
        checked: saved[row.id] ?? row.checked
    }))
        .map((row) => {
            const modeSelect =
                row.id === 'kerningGroups'
                    ? `<select class="convert-kg-mode-select" name="${kgRadioName}" data-kg-mode aria-label="Kerning group mode">
                        <option value="fill-missing" ${initialKgMode === 'fill-missing' ? 'selected' : ''}>Fill missing</option>
                        <option value="replace-all" ${initialKgMode === 'replace-all' ? 'selected' : ''}>Replace existing</option>
                    </select>`
                    : '';
            return `
        <div class="convert-option-card${row.checked ? '' : ' is-off'}" data-row="${row.id}">
            <label class="convert-option-label">
                <input type="checkbox" data-option="${row.id}" ${row.checked ? 'checked' : ''} />
                <span class="convert-option-text">
                    <span class="convert-option-header-row">
                        <span class="convert-option-title">${escapeHtml(row.title)}</span>
                        ${modeSelect}
                    </span>
                    <span class="convert-option-desc">${escapeHtml(row.description)}</span>
                </span>
            </label>
        </div>`;
        })
        .join('');

    let activePreview: SpeculativePreview | null = null;
    let skillCache: SessionSkillCache | null = null;
    let activeCategory: FontDiffCategory | undefined = undefined;
    let previewSeq = 0;

    const releaseActivePreview = () => {
        if (activePreview) {
            closeRustDoc(activePreview.cloneHandle);
            activePreview = null;
        }
    };

    const { overlay, close } = mountModalOverlay({
        zIndex: '10002',
        innerHTML: `
        <div class="info-popup font-diff-modal convert-to-counterpunch-modal" role="dialog" aria-modal="true" aria-label="Convert to Counterpunch">
            <div class="info-popup-header">
                <div class="font-diff-modal-heading">
                    <h3>Convert to Counterpunch</h3>
                    <span class="font-diff-modal-subtitle" data-diff-subtitle>Calculating changes…</span>
                </div>
                <button type="button" class="info-popup-close confirm-dialog-close-btn" aria-label="Cancel">
                    <span class="material-symbols-outlined">close</span>
                </button>
            </div>
            <div class="font-diff-modal-content">
                <div class="convert-options-grid">${rowsHtml}</div>
                <div class="font-diff-mount-host" data-diff-host>
                    <div class="font-diff-empty">Calculating changes…</div>
                </div>
            </div>
            <div class="font-diff-modal-footer">
                <span class="font-diff-modal-subtitle">All changes apply in one undo step</span>
                <div class="font-diff-footer-actions">
                    <button type="button" class="dialog-button" data-action="cancel">Cancel</button>
                    <button type="button" class="dialog-button dialog-button-primary" data-action="convert" disabled>Convert</button>
                </div>
            </div>
        </div>
    `,
        onCleanup: () => {
            previewSeq += 1;
            releaseActivePreview();
        },
        onDismiss: () => {}
    });

    const checkbox = (id: OptionId) =>
        overlay.querySelector(
            `[data-option="${id}"]`
        ) as HTMLInputElement | null;
    const kgSelect = () =>
        overlay.querySelector('[data-kg-mode]') as HTMLSelectElement | null;
    const selectedKgMode = (): KerningGroupAutoMode =>
        kgSelect()?.value === 'replace-all' ? 'replace-all' : 'fill-missing';
    const convertButton = overlay.querySelector(
        '[data-action="convert"]'
    ) as HTMLButtonElement;
    const subtitleEl = overlay.querySelector(
        '[data-diff-subtitle]'
    ) as HTMLElement;
    const diffHost = overlay.querySelector('[data-diff-host]') as HTMLElement;

    function selected(): Set<OptionId> {
        return new Set(
            OPTION_ROWS.filter((row) => checkbox(row.id)?.checked).map(
                (row) => row.id
            )
        );
    }

    function syncKgRadiosEnabled() {
        const enabled = Boolean(checkbox('kerningGroups')?.checked);
        const sel = kgSelect();
        if (sel) sel.disabled = !enabled;
        for (const row of OPTION_ROWS) {
            const pill = overlay.querySelector(`[data-row="${row.id}"]`);
            pill?.classList.toggle('is-off', !checkbox(row.id)?.checked);
        }
    }

    function rememberChoices() {
        const next: SavedConvertOptions = {
            rename: Boolean(checkbox('rename')?.checked),
            components: Boolean(checkbox('components')?.checked),
            kerningGroups: Boolean(checkbox('kerningGroups')?.checked),
            kerningGroupsMode: selectedKgMode(),
            features: Boolean(checkbox('features')?.checked)
        };
        Object.assign(saved, next);
        saveOptions(next);
    }

    async function refreshPreview(): Promise<void> {
        const seq = ++previewSeq;
        syncKgRadiosEnabled();
        const chosen = selected();
        const kgMode = selectedKgMode();

        if (chosen.size === 0) {
            releaseActivePreview();
            subtitleEl.textContent = 'No options selected';
            diffHost.innerHTML =
                '<div class="font-diff-empty">Select at least one option to preview changes.</div>';
            convertButton.disabled = true;
            return;
        }

        convertButton.disabled = true;
        subtitleEl.textContent = 'Calculating changes…';

        try {
            await withVisibleLoadingCursor(async () => {
                await ensureConvertibleFontReady(fontBefore);
                if (!overlay.isConnected || seq !== previewSeq) {
                    return;
                }
                if (window.currentFontModel !== fontBefore) {
                    close();
                    return;
                }
                const liveHandle = fontBefore.docHandle;
                if (!skillCache) {
                    skillCache = await prepareSessionSkillCache(liveHandle);
                }
                if (!overlay.isConnected || seq !== previewSeq) {
                    return;
                }
                if (window.currentFontModel !== fontBefore) {
                    close();
                    return;
                }
                const preview = await runSpeculativeConversion(
                    liveHandle,
                    fontBefore,
                    chosen,
                    kgMode,
                    skillCache
                );
                if (!overlay.isConnected || seq !== previewSeq) {
                    closeRustDoc(preview.cloneHandle);
                    return;
                }
                if (window.currentFontModel !== fontBefore) {
                    closeRustDoc(preview.cloneHandle);
                    close();
                    return;
                }
                releaseActivePreview();
                activePreview = preview;
                const subtitleNotes: string[] = [
                    formatFontDiffBriefSummary(preview.diff)
                ];
                const preservedExceptions =
                    preview.result.preservedKerningExceptionCount ?? 0;
                if (preservedExceptions > 0) {
                    subtitleNotes.push(
                        `${preservedExceptions} conflict ${preservedExceptions === 1 ? 'exception' : 'exceptions'} preserved`
                    );
                }
                const ungroupedTabular =
                    preview.result.excludedTabularKerningCount ?? 0;
                if (ungroupedTabular > 0) {
                    subtitleNotes.push(
                        `${ungroupedTabular} tabular ${ungroupedTabular === 1 ? 'glyph' : 'glyphs'} ungrouped`
                    );
                }
                subtitleEl.textContent = subtitleNotes.join(' · ');
                mountFontDiffView(diffHost, {
                    diff: preview.diff,
                    initialCategory: activeCategory,
                    hideEmptyTabs: false,
                    onCategoryChange: (cat) => {
                        activeCategory = cat;
                    },
                    resolveDrawingShapes: (glyph, drawing) => {
                        resolveDrawingShapesOnDemand(
                            liveHandle,
                            preview.cloneHandle,
                            glyph,
                            drawing
                        );
                    }
                });
                convertButton.disabled = preview.diff.isEmpty;
            });
        } catch (error) {
            console.error('Convert to Counterpunch preview failed', error);
            if (!overlay.isConnected || seq !== previewSeq) {
                return;
            }
            close();
            if (window.currentFontModel === fontBefore) {
                reportRefusedEdit(error);
            }
        }
    }

    function convert() {
        const preview = activePreview;
        const cache = skillCache;
        if (!preview || !cache || preview.diff.isEmpty) {
            return;
        }
        // Transfer ownership of the preview data before closing the overlay.
        activePreview = null;
        close();
        if (window.currentFontModel !== fontBefore) {
            closeRustDoc(preview.cloneHandle);
            return;
        }
        try {
            void commitPreviewToLiveFont(preview, cache, fontBefore)
                .catch((error) => {
                    console.error(
                        'Convert to Counterpunch commit failed',
                        error
                    );
                })
                .finally(() => {
                    closeRustDoc(preview.cloneHandle);
                });
        } catch {
            closeRustDoc(preview.cloneHandle);
        }
    }

    overlay.addEventListener('change', (event) => {
        const target = event.target as HTMLInputElement | null;
        if (
            target?.name === kgRadioName ||
            target?.dataset.option !== undefined
        ) {
            rememberChoices();
            void refreshPreview();
        }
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

    syncKgRadiosEnabled();
    void refreshPreview();
}
