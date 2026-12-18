import { Logger } from '../logger';
import { reportRefusedEdit } from '../glyph-canvas/edit-refusal-notice';
import { joinPathWithGlyphSeparator } from '../change-log';
import {
    deriveGlyphFilterChangesFromCommittedEntry,
    dedupeGlyphFilterChanges,
    type GlyphFilterCommittedEntry,
    type GlyphFilterLifecycleChange
} from '../glyph-filter-change-derivation';
import {
    GLYPH_FILTER_EVENT_TYPES,
    type GlyphFilterChange
} from '../glyph-filter-events';
import type { TransactionBufferedOperation } from '../patch-sync-engine';
import { runBridgeTransaction } from '../bridge-transaction';
import { withSuppressedModelRecording } from '../babelfont-model';
import {
    applyGeneratorBlocks,
    applyGeneratorClasses,
    blockDefinesAny,
    generatorStamp,
    listGeneratedBlocks,
    stripAutomaticBlocks,
    undefinedFeaReferences,
    type FeatureBlockSummary,
    type FeaturesDocument,
    type GeneratedBlock
} from './managed-features';
import { designerLanguageSystems } from './arabic-forms';
import {
    runHostPython,
    runHostPythonAsync,
    waitForPyodide
} from './host-python';
import { ENSURE_SKILLS } from './skill-registry';

const console = new Logger('FeatureGenerators');

const SKIP_LABELS = /^(Load font|Open font|Import font|Reload source)\b/;

export interface FeatureGeneratorInfo {
    generatorId: string;
    version: string;
    capability: string;
    eventTypes: string[];
    intentKeys: string[];
    entryPoint: string;
    regenerates: Record<string, boolean>;
    followsFeatures?: boolean;
    followRank?: number;
}

export interface FeatureBatch {
    changes: GlyphFilterChange[];
    lifecycle: GlyphFilterLifecycleChange[];
    intents: Record<string, unknown>;
    trigger: string;
    settingPluginId?: string;
    featureListChanged?: boolean;
}

interface GeneratorDiagnostics {
    generatorId: string;
    messages: string[];
}

export interface TakeoverPreview {
    diagnostics: GeneratorDiagnostics[];
    removed: FeatureBlockSummary[];
    /** Automatic blocks left in place because remaining code still uses them. */
    kept: FeatureBlockSummary[];
    generated: FeatureBlockSummary[];
    features: FeaturesDocument;
}

const MANUAL_BATCH = (): FeatureBatch => ({
    changes: [],
    lifecycle: [{ kind: 'created', glyphName: '*' }],
    intents: {},
    trigger: 'manual'
});

interface DiagnosticEntry {
    trigger: string;
    ran: string[];
    skipped: string[];
    error?: string;
    durationMs: number;
}

// A skill that lost every writing script it claims to another skill keeps
// its feature generators out too.
const ENSURE_FEATURE_GENERATORS = `
import builtins
${ENSURE_SKILLS}
if not hasattr(builtins, "_cp_feature_generators"):
    from importlib.metadata import entry_points
    builtins._cp_feature_generators = {}
    for entry in entry_points(group="counterpunch_feature_plugins"):
        dist = getattr(entry, "dist", None)
        if dist and str(dist.metadata["Name"]) in builtins._cp_inactive_skill_distributions:
            continue
        plugin = entry.load()()
        builtins._cp_feature_generators[plugin.generator_id] = plugin
`;

export function operationsToBatch(
    operations: readonly TransactionBufferedOperation[],
    intents: Record<string, unknown>
): FeatureBatch {
    const changes: GlyphFilterChange[] = [];
    const lifecycle: GlyphFilterLifecycleChange[] = [];
    for (const operation of operations) {
        const derived = deriveGlyphFilterChangesFromCommittedEntry({
            path: joinPathWithGlyphSeparator(operation.path),
            op: operation.op,
            oldValue: operation.oldValue,
            newValue: operation.newValue
        } satisfies GlyphFilterCommittedEntry);
        changes.push(...derived.changes);
        lifecycle.push(...derived.lifecycleChanges);
    }
    return {
        changes: dedupeGlyphFilterChanges(changes),
        lifecycle,
        intents,
        trigger: Object.keys(intents).length ? 'intent' : 'event',
        featureListChanged: featureTagsChanged(operations)
    };
}

function featureTags(value: unknown): string {
    const list = Array.isArray(value)
        ? value
        : (value as { features?: unknown } | null)?.features;
    if (!Array.isArray(list)) {
        return '';
    }
    return list
        .map((entry) => (Array.isArray(entry) ? String(entry[0] ?? '') : ''))
        .join('\0');
}

/** True when a commit adds, removes, or retags a feature block. */
export function featureTagsChanged(
    operations: readonly TransactionBufferedOperation[]
): boolean {
    for (const operation of operations) {
        if (operation.path[0] !== 'features') {
            continue;
        }
        if (operation.path.length === 1) {
            if (
                featureTags(operation.oldValue) !==
                featureTags(operation.newValue)
            ) {
                return true;
            }
            continue;
        }
        if (operation.path[1] !== 'features') {
            continue;
        }
        if (operation.path.length === 2) {
            if (
                featureTags(operation.oldValue) !==
                featureTags(operation.newValue)
            ) {
                return true;
            }
            continue;
        }
        if (operation.op === 'add' || operation.op === 'remove') {
            return true;
        }
        if (operation.path.length === 3 && operation.op === 'set') {
            const oldTag = Array.isArray(operation.oldValue)
                ? operation.oldValue[0]
                : undefined;
            const newTag = Array.isArray(operation.newValue)
                ? operation.newValue[0]
                : undefined;
            if (
                oldTag !== newTag ||
                operation.oldValue == null ||
                operation.newValue == null
            ) {
                return true;
            }
        }
    }
    return false;
}

/**
 * With `managed` false (Counterpunch does not own automatic features) only an
 * explicit user intent selects a generator; glyph and setting events do not.
 */
export function generatorMatches(
    generator: FeatureGeneratorInfo,
    batch: FeatureBatch,
    managed = true
): boolean {
    if (!managed) {
        return generator.intentKeys.some((key) => batch.intents[key] != null);
    }
    if (generator.followsFeatures && batch.featureListChanged) {
        return true;
    }
    if (batch.lifecycle.length) {
        return true;
    }
    if (generator.intentKeys.some((key) => batch.intents[key] != null)) {
        return true;
    }
    if (
        batch.trigger === 'setting' &&
        batch.settingPluginId === generator.generatorId &&
        Object.values(generator.regenerates).some(Boolean)
    ) {
        return true;
    }
    return batch.changes.some((change) =>
        generator.eventTypes.includes(change.type)
    );
}

class FeatureGeneratorEngine {
    private generators: FeatureGeneratorInfo[] = [];
    private ready: Promise<void> | null = null;
    private pending: Array<{ font: unknown; batch: FeatureBatch }> = [];
    readonly diagnostics: { entries: DiagnosticEntry[] } = { entries: [] };

    ensureReady(): Promise<void> {
        if (!this.ready) {
            this.ready = this.load().catch((error) => {
                this.ready = null;
                throw error;
            });
        }
        return this.ready;
    }

    buildDerivedOperations(
        operations: readonly TransactionBufferedOperation[],
        context: { label: string | null; intents?: Record<string, unknown> }
    ): TransactionBufferedOperation[] {
        if (context.label && SKIP_LABELS.test(context.label)) {
            return [];
        }
        const batch = operationsToBatch(operations, context.intents || {});
        this.noteSettingTrigger(operations, batch);
        if (
            !window.currentFontModel?.counterpunchManagesFeatures &&
            !Object.keys(batch.intents).length
        ) {
            return [];
        }
        if (!window.pyodide || !this.generators.length) {
            if (batch.lifecycle.length || Object.keys(batch.intents).length) {
                this.pending.push({ font: window.currentFontModel, batch });
                void this.ensureReady().catch((error) => {
                    console.warn(
                        'Deferred feature generator init failed:',
                        error
                    );
                });
            }
            return [];
        }
        return this.runGenerators(batch);
    }

    private async runFeatureUpdateTransaction(options: {
        label: string;
        batches: FeatureBatch[];
        onlyGeneratorId?: string;
        onError: (error: unknown) => void;
    }): Promise<void> {
        const font = window.currentFontModel;
        if (!font || !options.batches.length) {
            return;
        }
        if (
            window.fontManager?.usesLocalSparseHydration?.() ??
            window.fontManager?.isLocalSparseFont?.()
        ) {
            await window.fontManager.hydrateAllLocalGlyphs?.();
            if (window.currentFontModel !== font) {
                return;
            }
        }
        const bridge = window.patchSyncEngine;
        if (!bridge) {
            return;
        }
        try {
            bridge.assertLocalWriteAllowed?.(`edit “${options.label}”`);
            let changed = false;
            runBridgeTransaction(
                bridge,
                options.label,
                null,
                {
                    compileChangeSource: 'feature-code',
                    compileEditType: null
                },
                () => {
                    for (const batch of options.batches) {
                        const operations = this.runGenerators(
                            batch,
                            options.onlyGeneratorId,
                            { mutateModel: false }
                        );
                        if (operations[0]) {
                            font.features = operations[0]
                                .newValue as typeof font.features;
                            changed = true;
                        }
                    }
                }
            );
            if (changed) {
                window.dispatchEvent(
                    new CustomEvent('generatedFeaturesChanged')
                );
            }
        } catch (error) {
            options.onError(error);
        }
    }

    async regenerate(generatorId: string): Promise<void> {
        await this.runFeatureUpdateTransaction({
            label: 'Regenerate feature',
            batches: [MANUAL_BATCH()],
            onlyGeneratorId: generatorId,
            onError: reportRefusedEdit
        });
    }

    async flushPending(): Promise<void> {
        const font = window.currentFontModel;
        if (!this.pending.length || !font) {
            return;
        }
        const batches = this.pending
            .splice(0)
            .filter((entry) => entry.font === font)
            .map((entry) => entry.batch);
        await this.runFeatureUpdateTransaction({
            label: 'Update generated features',
            batches,
            onError: (error) => {
                console.warn('Deferred feature generation skipped:', error);
            }
        });
    }

    /** Features as plain data, or an empty document. */
    private snapshotFeatures(): FeaturesDocument {
        const font = window.currentFontModel;
        return JSON.parse(
            JSON.stringify(
                font?.features || { classes: {}, prefixes: {}, features: [] }
            )
        ) as FeaturesDocument;
    }

    /**
     * Automatic blocks that a takeover would delete, and the features the
     * generators would write in their place. Does not touch the model.
     */
    previewTakeover(): TakeoverPreview | null {
        if (!window.currentFontModel || !this.generators.length) {
            return null;
        }
        const original = this.snapshotFeatures();
        // An automatic block that no generator replaces may still define a
        // class or lookup that manual code uses. Keep those, so the features
        // still compile, until nothing that remains has a dangling reference.
        const retain = new Set<string>();
        for (;;) {
            const stripped = stripAutomaticBlocks(original, retain);
            const result = this.computeGeneratedFeatures(
                MANUAL_BATCH(),
                stripped.features
            );
            if (result.failed) {
                return null;
            }
            const missing = undefinedFeaReferences(result.features);
            const needed = stripped.removed.filter((block) =>
                blockDefinesAny(block, missing)
            );
            if (!needed.length) {
                return {
                    diagnostics: result.diagnostics,
                    removed: stripped.removed,
                    kept: stripped.kept,
                    generated: listGeneratedBlocks(result.features),
                    features: result.features
                };
            }
            needed.forEach((block) => retain.add(block.key));
        }
    }

    /** Replace every automatic block with generated output. Caller owns the transaction. */
    applyTakeover(): boolean {
        const font = window.currentFontModel;
        const preview = this.previewTakeover();
        if (!font || !preview) {
            return false;
        }
        this.reportDiagnostics(preview.diagnostics);
        font.features = preview.features as typeof font.features;
        window.dispatchEvent(new CustomEvent('generatedFeaturesChanged'));
        return true;
    }

    private runGenerators(
        batch: FeatureBatch,
        onlyGeneratorId?: string,
        options?: { mutateModel?: boolean }
    ): TransactionBufferedOperation[] {
        const font = window.currentFontModel;
        if (!font) {
            return [];
        }
        const result = this.computeGeneratedFeatures(
            batch,
            this.snapshotFeatures(),
            onlyGeneratorId
        );
        this.reportDiagnostics(result.diagnostics);
        if (!result.changed || result.failed) {
            return [];
        }
        const features = result.features;
        const oldValue = font.features;
        if (options?.mutateModel !== false) {
            // The returned operation updates the sync document. The Features panel
            // reads the live model, which the setters never touched.
            withSuppressedModelRecording(() => {
                font.features = features as typeof font.features;
            });
            // The Features list only reloads on fontModelSync, which local
            // commits do not send. Tell that panel the model changed.
            window.dispatchEvent(new CustomEvent('generatedFeaturesChanged'));
        }
        return [
            {
                op: 'set',
                path: ['features'],
                oldValue,
                newValue: features
            }
        ];
    }

    private computeGeneratedFeatures(
        batch: FeatureBatch,
        baseFeatures: FeaturesDocument,
        onlyGeneratorId?: string
    ): {
        features: FeaturesDocument;
        changed: boolean;
        failed: boolean;
        diagnostics: GeneratorDiagnostics[];
    } {
        const started = performance.now();
        const diagnostics: GeneratorDiagnostics[] = [];
        const font = window.currentFontModel;
        const managed =
            batch.trigger === 'manual' ||
            Boolean(font?.counterpunchManagesFeatures);
        const ran: string[] = [];
        const skipped: string[] = [];
        let features = baseFeatures;
        let changed = false;
        const ordered = [...this.generators].sort(
            (left, right) =>
                Number(Boolean(left.followsFeatures)) -
                    Number(Boolean(right.followsFeatures)) ||
                (left.followRank || 0) - (right.followRank || 0)
        );
        const primaryWillRun = ordered.some(
            (generator) =>
                !generator.followsFeatures &&
                (!onlyGeneratorId ||
                    generator.generatorId === onlyGeneratorId) &&
                generatorMatches(generator, batch, managed)
        );
        for (const generator of ordered) {
            if (onlyGeneratorId && generator.generatorId !== onlyGeneratorId) {
                continue;
            }
            const selected =
                generatorMatches(generator, batch, managed) ||
                (generator.followsFeatures && primaryWillRun);
            if (!selected) {
                skipped.push(generator.generatorId);
                continue;
            }
            try {
                const outcome = this.callGenerator(generator, batch, features);
                if (!outcome || outcome.needsRebuild === false) {
                    skipped.push(generator.generatorId);
                    continue;
                }
                const nextBlocks = applyGeneratorBlocks(
                    features,
                    generator.generatorId,
                    generator.version,
                    generator.capability,
                    outcome.blocks
                );
                const nextClasses = applyGeneratorClasses(
                    nextBlocks || features,
                    generator.generatorId,
                    generator.version,
                    generator.capability,
                    outcome.classes
                );
                ran.push(generator.generatorId);
                if (outcome.diagnostics.length) {
                    diagnostics.push({
                        generatorId: generator.generatorId,
                        messages: outcome.diagnostics
                    });
                }
                if (nextClasses) {
                    features = nextClasses;
                    changed = true;
                } else if (nextBlocks) {
                    features = nextBlocks;
                    changed = true;
                }
            } catch (error) {
                const message =
                    error instanceof Error ? error.message : String(error);
                console.warn(
                    `Feature generator ${generator.generatorId} failed`,
                    message
                );
                this.record(batch.trigger, ran, skipped, message, started);
                return {
                    features: baseFeatures,
                    changed: false,
                    failed: true,
                    diagnostics
                };
            }
        }
        this.record(batch.trigger, ran, skipped, undefined, started);
        return { features, changed, failed: false, diagnostics };
    }

    private reportDiagnostics(diagnostics: GeneratorDiagnostics[]): void {
        for (const { generatorId, messages } of diagnostics) {
            console.warn(
                `${generatorId} reported ${messages.length} diagnostic${messages.length === 1 ? '' : 's'}`,
                messages.slice(0, 3).join(' ')
            );
        }
    }

    private callGenerator(
        generator: FeatureGeneratorInfo,
        batch: FeatureBatch,
        features: FeaturesDocument
    ): {
        blocks: GeneratedBlock[];
        classes: Array<{ name: string; code: string; block: string }>;
        diagnostics: string[];
        needsRebuild: boolean;
    } | null {
        const font = window.currentFontModel;
        const managedBlocks: Record<string, string> = {};
        for (const [tag, code] of features.features || []) {
            const stamp = generatorStamp(code);
            if (stamp?.generator !== generator.generatorId) {
                continue;
            }
            managedBlocks[tag] = code.code || '';
        }
        const context = {
            managed_blocks: managedBlocks,
            languagesystem_text: designerLanguageSystems(features)
        };
        const liveFeatures = font?.features;
        if (font) {
            withSuppressedModelRecording(() => {
                font.features = features as typeof font.features;
            });
        }
        try {
            const result = runHostPython(`
import json, builtins, js
from types import SimpleNamespace
${ENSURE_FEATURE_GENERATORS}
batch = json.loads(${JSON.stringify(JSON.stringify(batch))})
context = json.loads(${JSON.stringify(JSON.stringify(context))})
raw_font = js.window.currentFontModel
class _SparseFeatureFontProxy:
    def __init__(self, target):
        self._target = target
        self._glyphs_cache = None
    @property
    def glyphs(self):
        if self._glyphs_cache is None:
            combined = list(getattr(self._target, 'glyphs', None) or [])
            list_sparse = getattr(self._target, '_listSparseCatalogGlyphs', None)
            if callable(list_sparse):
                for entry in list(list_sparse() or []):
                    combined.append(SimpleNamespace(
                        name=str(getattr(entry, 'name', '') or ''),
                        codepoints=[int(cp) for cp in list(getattr(entry, 'codepoints', None) or [])],
                        drawings=[],
                    ))
            self._glyphs_cache = combined
        return self._glyphs_cache
    def __getattr__(self, name):
        return getattr(self._target, name)
font = _SparseFeatureFontProxy(raw_font) if raw_font is not None else None
generator = builtins._cp_feature_generators.get(${JSON.stringify(generator.generatorId)})
if generator is None:
    raise RuntimeError('generator missing')
needs = True
intents = batch.get('intents') or {}
# An intent is enough. needs_rebuild used to require a glyph edit, so
# recomposing an already-empty shell never wrote the feature.
forced = False
for key in list(getattr(generator, 'INTENT_KEYS', []) or []):
    intent = intents.get(key) or {}
    added = intent.get('add') or []
    removed = intent.get('remove') or []
    if added or removed:
        forced = True
if not forced and hasattr(generator, 'needs_rebuild') and batch.get('trigger') != 'manual':
    needs = bool(generator.needs_rebuild(batch, font, context))
produced = generator.generate(batch, font, context) if needs else {'blocks': [], 'diagnostics': [], 'classes': []}
json.dumps({'needsRebuild': needs, 'blocks': produced.get('blocks') or [], 'classes': produced.get('classes') or [], 'diagnostics': produced.get('diagnostics') or []})
`);
            return JSON.parse(String(result));
        } finally {
            if (font) {
                withSuppressedModelRecording(() => {
                    font.features = liveFeatures as typeof font.features;
                });
            }
        }
    }

    private noteSettingTrigger(
        operations: readonly TransactionBufferedOperation[],
        batch: FeatureBatch
    ): void {
        for (const operation of operations) {
            if (operation.path[0] !== 'format_specific') {
                continue;
            }
            const pairs =
                operation.path.length === 1
                    ? changedPluginSettings(
                          operation.oldValue,
                          operation.newValue
                      )
                    : [
                          [
                              String(operation.path[2] || ''),
                              String(operation.path[4] || '')
                          ]
                      ];
            for (const [pluginId, settingId] of pairs) {
                const generator = this.generators.find(
                    (item) => item.generatorId === pluginId
                );
                if (generator?.regenerates[settingId]) {
                    batch.trigger = 'setting';
                    batch.settingPluginId = pluginId;
                }
            }
        }
    }

    private record(
        trigger: string,
        ran: string[],
        skipped: string[],
        error: string | undefined,
        started: number
    ): void {
        this.diagnostics.entries.push({
            trigger,
            ran,
            skipped,
            error,
            durationMs: performance.now() - started
        });
        if (this.diagnostics.entries.length > 200) {
            this.diagnostics.entries.shift();
        }
    }

    private async load(): Promise<void> {
        await waitForPyodide();
        const result = await runHostPythonAsync(`
import json, builtins
${ENSURE_FEATURE_GENERATORS}
found = []
for plugin in builtins._cp_feature_generators.values():
    found.append({
        'generatorId': plugin.generator_id,
        'version': plugin.version,
        'capability': plugin.capability,
        'eventTypes': list(getattr(plugin, 'EVENT_TYPES', [])),
        'intentKeys': list(getattr(plugin, 'INTENT_KEYS', [])),
        'entryPoint': plugin.generator_id,
        'settings': list(getattr(plugin, 'SETTINGS', [])),
        'followsFeatures': bool(getattr(plugin, 'follows_features', False)),
        'followRank': int(getattr(plugin, 'follow_rank', 0) or 0),
    })
json.dumps(found)
`);
        const parsed = JSON.parse(String(result)) as Array<
            FeatureGeneratorInfo & { settings?: Array<Record<string, unknown>> }
        >;
        this.generators = [];
        for (const item of parsed) {
            const unknown = item.eventTypes.filter(
                (eventType) =>
                    !GLYPH_FILTER_EVENT_TYPES.includes(
                        eventType as (typeof GLYPH_FILTER_EVENT_TYPES)[number]
                    )
            );
            if (unknown.length) {
                console.warn(
                    `Ignoring ${item.generatorId}; unknown events ${unknown.join(', ')}`
                );
                continue;
            }
            const regenerates: Record<string, boolean> = {};
            for (const setting of item.settings || []) {
                if (typeof setting.id === 'string') {
                    regenerates[setting.id] = setting.regenerates !== false;
                }
            }
            this.generators.push({ ...item, regenerates });
            const { pluginSettingsRegistry } =
                await import('../plugin-settings/plugin-settings-registry');
            pluginSettingsRegistry.register(
                item.generatorId,
                item.version,
                item.settings || []
            );
        }
        if (typeof window !== 'undefined') {
            window.dispatchEvent(new CustomEvent('pluginSettingsRegistered'));
        }
        if (typeof window !== 'undefined') {
            window.__featureGeneratorDiagnostics = this.diagnostics;
        }
        await this.flushPending();
    }
}

function changedPluginSettings(
    oldValue: unknown,
    newValue: unknown
): Array<[string, string]> {
    const key = 'com.counterpunch.plugin-settings';
    const before = ((oldValue as Record<string, unknown> | undefined)?.[key] ||
        {}) as Record<string, { values?: Record<string, unknown> }>;
    const after = ((newValue as Record<string, unknown> | undefined)?.[key] ||
        {}) as Record<string, { values?: Record<string, unknown> }>;
    const pairs: Array<[string, string]> = [];
    for (const pluginId of new Set([
        ...Object.keys(before),
        ...Object.keys(after)
    ])) {
        const oldValues = before[pluginId]?.values || {};
        const newValues = after[pluginId]?.values || {};
        for (const settingId of new Set([
            ...Object.keys(oldValues),
            ...Object.keys(newValues)
        ])) {
            if (oldValues[settingId] !== newValues[settingId]) {
                pairs.push([pluginId, settingId]);
            }
        }
    }
    return pairs;
}

export const featureGeneratorEngine = new FeatureGeneratorEngine();
