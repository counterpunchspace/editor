import {
    get_font_features_with_tables,
    get_font_language_systems,
    get_stylistic_set_names
} from '../opentype-table-reader';
import {
    DEFAULT_ON_FEATURES,
    extractFontLanguageSystemPairs,
    getOpenTypeLanguageName,
    getOpenTypeScriptName,
    getOpentypeFeatureInfo
} from '../opentype-features';
import { Logger } from '../logger';

export type LanguageSystemSelection =
    | { kind: 'auto' }
    | { kind: 'script_default'; script: string }
    | { kind: 'language'; script: string; language: string };

export interface LanguageSystemGroup {
    script: string;
    scriptName: string;
    languages: Array<{ tag: string; name: string }>;
}

export type CompiledLanguageSystems = Record<string, Record<string, string[]>>;

export function parseLanguageSystemsJson(
    json: string
): CompiledLanguageSystems {
    const parsed: unknown = JSON.parse(json);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return {};
    }
    const result: CompiledLanguageSystems = {};
    for (const [scriptTag, langsValue] of Object.entries(
        parsed as Record<string, unknown>
    )) {
        if (
            !langsValue ||
            typeof langsValue !== 'object' ||
            Array.isArray(langsValue)
        ) {
            continue;
        }
        const scriptKey = scriptTag.trim();
        if (!scriptKey) continue;
        const langsOut: Record<string, string[]> = {};
        for (const [langTag, featsValue] of Object.entries(
            langsValue as Record<string, unknown>
        )) {
            if (!Array.isArray(featsValue)) continue;
            const langKey = langTag.trim();
            if (!langKey) continue;
            langsOut[langKey] = featsValue.filter(
                (item): item is string => typeof item === 'string'
            );
        }
        result[scriptKey] = langsOut;
    }
    return result;
}

export function encodeLanguageSystemSelection(
    selection: LanguageSystemSelection
): string {
    if (selection.kind === 'auto') {
        return 'auto';
    }
    if (selection.kind === 'script_default') {
        return `script:${selection.script}`;
    }
    return `lang:${selection.script}:${selection.language}`;
}

export function decodeLanguageSystemSelection(
    value: string
): LanguageSystemSelection {
    if (value.startsWith('script:')) {
        const script = value.slice('script:'.length).trim();
        if (script) {
            return { kind: 'script_default', script };
        }
    } else if (value.startsWith('lang:')) {
        const rest = value.slice('lang:'.length);
        const sep = rest.indexOf(':');
        if (sep > 0) {
            const script = rest.slice(0, sep).trim();
            const language = rest.slice(sep + 1).trim();
            if (script && language) {
                return { kind: 'language', script, language };
            }
        }
    }
    return { kind: 'auto' };
}

export function encodeUrlLanguageSystem(
    selection: LanguageSystemSelection
): string | null {
    if (selection.kind === 'auto') {
        return null;
    }
    if (selection.kind === 'script_default') {
        return `${selection.script}:dflt`;
    }
    return `${selection.script}:${selection.language}`;
}

export function decodeUrlLanguageSystem(
    param: string | null | undefined
): LanguageSystemSelection {
    if (!param) {
        return { kind: 'auto' };
    }
    const trimmed = param.trim();
    const sep = trimmed.indexOf(':');
    if (sep <= 0) {
        return { kind: 'auto' };
    }
    const script = trimmed.slice(0, sep).trim();
    const language = trimmed.slice(sep + 1).trim();
    if (!script || !language) {
        return { kind: 'auto' };
    }
    if (language.toLowerCase() === 'dflt') {
        return { kind: 'script_default', script };
    }
    return { kind: 'language', script, language };
}

export function hasNonTrivialLanguageSystems(
    groups: readonly LanguageSystemGroup[]
): boolean {
    if (groups.length > 1) {
        return true;
    }
    return groups.some((group) =>
        group.languages.some((lang) => lang.tag.toLowerCase() !== 'dflt')
    );
}

const console = new Logger('OpentypeFeatures');

const GLYPHS_FEATURE_LABELS_KEY = 'com.schriftgestalt.Glyphs.labels';

export function parseStylisticSetNamesJson(
    json: string
): Record<string, string> {
    const parsed: unknown = JSON.parse(json);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return {};
    }
    const names: Record<string, string> = {};
    for (const [tag, value] of Object.entries(
        parsed as Record<string, unknown>
    )) {
        if (typeof value === 'string' && value.length > 0) {
            names[tag] = value;
        }
    }
    return names;
}

function isStylisticSetTag(tag: string): boolean {
    return /^ss\d{2}$/.test(tag);
}

function featureCodeString(codeData: unknown): string {
    if (typeof codeData === 'string') {
        return codeData;
    }
    if (codeData && typeof codeData === 'object' && 'code' in codeData) {
        const code = (codeData as { code?: unknown }).code;
        if (typeof code === 'string') {
            return code;
        }
    }
    return '';
}

function featureFormatSpecific(
    codeData: unknown
): Record<string, unknown> | null {
    if (!codeData || typeof codeData !== 'object') {
        return null;
    }
    const formatSpecific = (codeData as { format_specific?: unknown })
        .format_specific;
    if (
        !formatSpecific ||
        typeof formatSpecific !== 'object' ||
        Array.isArray(formatSpecific)
    ) {
        return null;
    }
    return formatSpecific as Record<string, unknown>;
}

function extractFeatureNamesBody(code: string): string | null {
    const keyword = code.search(/\bfeatureNames\b/);
    if (keyword < 0) {
        return null;
    }
    const brace = code.indexOf('{', keyword);
    if (brace < 0) {
        return null;
    }
    let depth = 0;
    let inString = false;
    for (let i = brace; i < code.length; i++) {
        const char = code[i];
        if (inString) {
            if (char === '\\') {
                i += 1;
                continue;
            }
            if (char === '"') {
                inString = false;
            }
            continue;
        }
        if (char === '"') {
            inString = true;
            continue;
        }
        if (char === '{') {
            depth += 1;
        } else if (char === '}') {
            depth -= 1;
            if (depth === 0) {
                return code.slice(brace + 1, i);
            }
        }
    }
    return null;
}

function parseNameLanguageId(raw: string | undefined): number | null {
    if (!raw) {
        return null;
    }
    if (raw.toLowerCase().startsWith('0x')) {
        const parsed = Number.parseInt(raw.slice(2), 16);
        return Number.isFinite(parsed) ? parsed : null;
    }
    const parsed = Number.parseInt(raw, 10);
    return Number.isFinite(parsed) ? parsed : null;
}

/** Pull the UI string out of an AFDKO `featureNames { ... }` block. */
export function parseFeatureNamesUiName(code: string): string | null {
    const body = extractFeatureNamesBody(code);
    if (body === null) {
        return null;
    }

    const namePattern =
        /\bname(?:\s+(\d+)(?:\s+(\d+)(?:\s+(0x[0-9a-fA-F]+|\d+))?)?)?\s*"((?:\\.|[^"\\])*)"/g;

    type Candidate = {
        platform: number | null;
        encoding: number | null;
        language: number | null;
        text: string;
    };
    const candidates: Candidate[] = [];
    let match: RegExpExecArray | null;
    while ((match = namePattern.exec(body)) !== null) {
        const text = match[4].replace(/\\"/g, '"').replace(/\\\\/g, '\\');
        if (!text) {
            continue;
        }
        candidates.push({
            platform: match[1] ? Number.parseInt(match[1], 10) : null,
            encoding: match[2] ? Number.parseInt(match[2], 10) : null,
            language: parseNameLanguageId(match[3]),
            text
        });
    }
    if (candidates.length === 0) {
        return null;
    }

    const windowsEnglish = candidates.find(
        (candidate) =>
            candidate.platform === 3 &&
            (candidate.encoding === 1 || candidate.encoding === null) &&
            (candidate.language === 0x0409 || candidate.language === null)
    );
    if (windowsEnglish) {
        return windowsEnglish.text;
    }
    const windows = candidates.find((candidate) => candidate.platform === 3);
    if (windows) {
        return windows.text;
    }
    const mac = candidates.find((candidate) => candidate.platform === 1);
    if (mac) {
        return mac.text;
    }
    return candidates[0].text;
}

/** Pull the English (or first) Glyphs.app stylistic-set label. */
export function parseGlyphsFeatureLabel(
    formatSpecific: Record<string, unknown> | null
): string | null {
    if (!formatSpecific) {
        return null;
    }
    const labels = formatSpecific[GLYPHS_FEATURE_LABELS_KEY];
    if (!Array.isArray(labels)) {
        return null;
    }
    const parsed: Array<{ language: string; value: string }> = [];
    for (const label of labels) {
        if (!label || typeof label !== 'object') {
            continue;
        }
        const record = label as Record<string, unknown>;
        const value = record.value;
        if (typeof value !== 'string' || value.length === 0) {
            continue;
        }
        const language =
            typeof record.language === 'string' ? record.language.trim() : '';
        parsed.push({ language, value });
    }
    const english = parsed.find((label) =>
        label.language.toUpperCase().startsWith('ENG')
    );
    return english?.value ?? parsed[0]?.value ?? null;
}

/**
 * Source-side stylistic set names: AFDKO `featureNames` first, then
 * Glyphs `com.schriftgestalt.Glyphs.labels`.
 */
export function collectSourceStylisticSetNames(
    features: Array<[string, unknown]>
): Record<string, string> {
    const names: Record<string, string> = {};
    for (const [tag, codeData] of features) {
        if (!isStylisticSetTag(tag) || names[tag]) {
            continue;
        }
        const fromFeatureNames = parseFeatureNamesUiName(
            featureCodeString(codeData)
        );
        if (fromFeatureNames) {
            names[tag] = fromFeatureNames;
            continue;
        }
        const fromGlyphs = parseGlyphsFeatureLabel(
            featureFormatSpecific(codeData)
        );
        if (fromGlyphs) {
            names[tag] = fromGlyphs;
        }
    }
    return names;
}

export function resolveFeatureUiName(
    tag: string,
    genericDescription: string,
    compiledStylisticSetNames: Record<string, string>,
    sourceStylisticSetNames: Record<string, string> = {}
): { description: string; hasCustomName: boolean } {
    const compiledName = compiledStylisticSetNames[tag];
    if (compiledName) {
        return { description: compiledName, hasCustomName: true };
    }
    const sourceName = sourceStylisticSetNames[tag];
    if (sourceName) {
        return { description: sourceName, hasCustomName: true };
    }
    return {
        description: genericDescription || tag,
        hasCustomName: false
    };
}

export function registerCallback(
    callbacks: Record<string, Function[]>,
    event: string,
    callback: Function
): void {
    (callbacks[event] ??= []).push(callback);
}

export function emitCallbacks(
    callbacks: Record<string, Function[]>,
    event: string,
    args: any[]
): void {
    for (const callback of callbacks[event] || []) callback(...args);
}

export class FeaturesManager {
    featureSettings: Record<string, boolean>;
    defaultFeatureSettings: Record<string, boolean>;
    featureAvailabilityInEditingSubset: Record<string, boolean>;
    editingFontBytes: Uint8Array | null;
    featuresSection: HTMLElement | null;
    featureResetButton: HTMLButtonElement | null;
    languageSelect: HTMLSelectElement | null;
    languageSelection: LanguageSystemSelection;
    compiledLanguageSystems: CompiledLanguageSystems;
    callbacks: Record<string, Function[]>;
    private renderGeneration = 0;
    private lastRenderedFeaturesSignature: string | null = null;
    private hasLoadedFontFeatures = false;

    constructor() {
        this.callbacks = {};
        this.featureSettings = {}; // Store OpenType feature on/off states
        this.defaultFeatureSettings = {}; // Store default states for reset
        this.featureAvailabilityInEditingSubset = {}; // Store if feature is available in current editing subset
        this.editingFontBytes = null; // Editing font bytes (subset with closure)
        this.featuresSection = null;
        this.featureResetButton = null;
        this.languageSelect = null;
        this.languageSelection = { kind: 'auto' };
        this.compiledLanguageSystems = {};
    }

    on(event: string, callback: Function) {
        registerCallback(this.callbacks, event, callback);
    }

    call(event: string, ...args: any[]) {
        emitCallbacks(this.callbacks, event, args);
    }

    createFeaturesSection() {
        this.renderGeneration += 1;
        const featuresSection = document.createElement('div');
        featuresSection.id = 'glyph-features-section';
        this.featuresSection = featuresSection;
        this.featureResetButton = null;
        this.languageSelect = null;
        this.lastRenderedFeaturesSignature = null;
        return featuresSection;
    }

    reset(): void {
        this.renderGeneration += 1;
        this.lastRenderedFeaturesSignature = null;
        this.featureSettings = {};
        this.defaultFeatureSettings = {};
        this.featureAvailabilityInEditingSubset = {};
        this.editingFontBytes = null;
        this.featureResetButton = null;
        this.languageSelect = null;
        this.languageSelection = { kind: 'auto' };
        this.compiledLanguageSystems = {};
        this.featuresSection?.replaceChildren();
    }

    getLanguageSystemGroups(): {
        groups: LanguageSystemGroup[];
        compiled: CompiledLanguageSystems;
    } {
        const compiled = this.readCompiledLanguageSystems();
        this.compiledLanguageSystems = compiled;

        const sourcePairs = extractFontLanguageSystemPairs(
            window.currentFontModel?.features
        );
        const merged = new Map<string, Set<string>>();
        const addPair = (scriptTag: string, langTag: string) => {
            const sc = scriptTag.trim();
            const lg = langTag.trim();
            if (!sc || !lg) return;
            let set = merged.get(sc);
            if (!set) {
                set = new Set<string>();
                merged.set(sc, set);
            }
            set.add(lg.toLowerCase() === 'dflt' ? 'dflt' : lg);
        };

        for (const [scriptTag, langs] of Object.entries(sourcePairs)) {
            for (const langTag of langs) {
                addPair(scriptTag, langTag);
            }
        }
        for (const [scriptTag, langs] of Object.entries(compiled)) {
            for (const langTag of Object.keys(langs)) {
                addPair(scriptTag, langTag);
            }
        }

        const sortedScripts = Array.from(merged.keys()).sort((a, b) => {
            if (a === 'DFLT' && b !== 'DFLT') return -1;
            if (b === 'DFLT' && a !== 'DFLT') return 1;
            return getOpenTypeScriptName(a).localeCompare(
                getOpenTypeScriptName(b)
            );
        });

        const groups: LanguageSystemGroup[] = sortedScripts.map((script) => {
            const langSet = merged.get(script)!;
            langSet.add('dflt');
            const namedLangs = Array.from(langSet)
                .filter((lang) => lang !== 'dflt')
                .sort((a, b) =>
                    getOpenTypeLanguageName(a).localeCompare(
                        getOpenTypeLanguageName(b)
                    )
                )
                .map((tag) => ({
                    tag,
                    name: getOpenTypeLanguageName(tag)
                }));
            return {
                script,
                scriptName: getOpenTypeScriptName(script),
                languages: [{ tag: 'dflt', name: 'Default' }, ...namedLangs]
            };
        });

        return { groups, compiled };
    }

    private readCompiledLanguageSystems(): CompiledLanguageSystems {
        if (!this.editingFontBytes) {
            return {};
        }
        try {
            return parseLanguageSystemsJson(
                get_font_language_systems(this.editingFontBytes)
            );
        } catch (error) {
            console.warn(
                '[Features]',
                'Could not get editing font language systems:',
                error
            );
            return {};
        }
    }

    private isSelectionInGroups(
        selection: LanguageSystemSelection,
        groups: readonly LanguageSystemGroup[]
    ): boolean {
        if (selection.kind === 'auto') {
            return true;
        }
        const group = groups.find((g) => g.script === selection.script);
        if (!group) {
            return false;
        }
        if (selection.kind === 'script_default') {
            return true;
        }
        return group.languages.some((l) => l.tag === selection.language);
    }

    getSelectedLanguageSystemLabel(): string {
        const sel = this.languageSelection;
        if (sel.kind === 'auto') {
            return 'Default (Auto)';
        }
        if (sel.kind === 'script_default') {
            return `${getOpenTypeScriptName(sel.script)} (${sel.script}/dflt)`;
        }
        return `${getOpenTypeLanguageName(sel.language)} (${sel.script}/${sel.language})`;
    }

    getFeaturesForSelection(
        compiled: CompiledLanguageSystems
    ): Set<string> | null {
        const sel = this.languageSelection;
        if (sel.kind === 'auto' || Object.keys(compiled).length === 0) {
            return null;
        }
        const scriptEntry = compiled[sel.script];
        if (!scriptEntry) {
            return new Set();
        }
        if (sel.kind === 'script_default') {
            return new Set(scriptEntry['dflt'] || []);
        }
        const explicit = scriptEntry[sel.language];
        if (explicit) {
            return new Set(explicit);
        }
        return new Set(scriptEntry['dflt'] || []);
    }

    setLanguageSelection(selection: LanguageSystemSelection): void {
        const prev = encodeLanguageSystemSelection(this.languageSelection);
        const next = encodeLanguageSystemSelection(selection);
        if (prev === next) {
            return;
        }
        this.languageSelection = selection;
        void this.updateFeaturesUI();
        this.call('change');
    }

    getUrlLanguageParam(): string | null {
        return encodeUrlLanguageSystem(this.languageSelection);
    }

    setLanguageFromUrlParam(param: string | null | undefined): boolean {
        const nextSelection = decodeUrlLanguageSystem(param);
        const prev = encodeLanguageSystemSelection(this.languageSelection);
        const next = encodeLanguageSystemSelection(nextSelection);
        if (prev === next) {
            return false;
        }
        this.languageSelection = nextSelection;
        if (this.languageSelect) {
            this.languageSelect.value = next;
        }
        void this.updateFeaturesUI();
        return true;
    }

    getFeatureOverrides(): Record<string, boolean> {
        const overrides: Record<string, boolean> = {};
        for (const [tag, enabled] of Object.entries(this.featureSettings)) {
            const defaultVal =
                tag in this.defaultFeatureSettings
                    ? this.defaultFeatureSettings[tag] === true
                    : DEFAULT_ON_FEATURES.has(tag);
            if (enabled !== defaultVal) {
                overrides[tag] = enabled;
            }
        }
        return overrides;
    }

    applyFeatureOverrides(overrides: Record<string, boolean>): boolean {
        let changed = false;
        for (const [tag, enabled] of Object.entries(overrides)) {
            if (this.featureSettings[tag] !== enabled) {
                this.featureSettings[tag] = enabled;
                changed = true;
            }
        }
        this.syncFeatureButtonEnabledClasses();
        this.updateFeatureResetButton();
        return changed;
    }

    async setFeatureOverrides(
        overrides: Record<string, boolean>
    ): Promise<void> {
        if (!this.featuresSection) {
            throw new Error('OpenType features UI is not ready');
        }

        const buttons = Array.from(
            this.featuresSection.querySelectorAll<HTMLButtonElement>(
                'button[data-feature-tag]'
            )
        );
        if (buttons.length === 0) {
            await this.updateFeaturesUI();
            await new Promise<void>((resolve) => {
                requestAnimationFrame(() => resolve());
            });
        }

        const changed = this.applyFeatureOverrides(overrides);
        if (changed) {
            this.call('change');
        }
    }

    getHarfBuzzShapingOptions(): { script?: string; language?: string } {
        const sel = this.languageSelection;
        if (sel.kind === 'auto') {
            return {};
        }
        if (sel.kind === 'script_default') {
            return { script: `ot:${sel.script}` };
        }
        return {
            script: `ot-hybrid:${sel.script}`,
            language: `ot:${sel.language}`
        };
    }

    /**
     * Sort features by their order in the source font.
     * Features defined in the source are ordered by their first occurrence.
     * Compile-time features (not in source) are appended at the end,
     * preserving their relative order from the compiled font.
     */
    sortFeaturesBySourceOrder(
        features: Array<{ tag: string; [key: string]: any }>
    ): Array<{ tag: string; [key: string]: any }> {
        // Get source features from the font model
        const sourceFeatures = window.currentFontModel?.features?.features;
        if (!sourceFeatures || !Array.isArray(sourceFeatures)) {
            return features;
        }

        // Build a map of feature tag -> first index in source
        const sourceOrderMap = new Map<string, number>();
        sourceFeatures.forEach(([tag], index) => {
            if (!sourceOrderMap.has(tag)) {
                sourceOrderMap.set(tag, index);
            }
        });

        // Separate features into source-defined and compile-time
        const sourceFeaturesList: Array<{ tag: string; [key: string]: any }> =
            [];
        const compileTimeFeatures: Array<{
            tag: string;
            [key: string]: any;
        }> = [];

        features.forEach((feature) => {
            if (sourceOrderMap.has(feature.tag)) {
                sourceFeaturesList.push(feature);
            } else {
                compileTimeFeatures.push(feature);
            }
        });

        // Sort source features by their first occurrence index
        sourceFeaturesList.sort((a, b) => {
            const indexA = sourceOrderMap.get(a.tag)!;
            const indexB = sourceOrderMap.get(b.tag)!;
            return indexA - indexB;
        });

        // Compile-time features stay in their original order (already in features array order)
        // Append compile-time features after source features
        return [...sourceFeaturesList, ...compileTimeFeatures];
    }

    async getDiscretionaryFeatures() {
        const fontModel = window.currentFontModel;
        if (!fontModel?.features?.features) {
            console.log('[Features]', 'No feature model available');
            return [];
        }

        try {
            const sourceFeatureTags = Array.from(
                new Set(
                    fontModel.features.features
                        .map(([tag]: [string, unknown]) => tag)
                        .filter(Boolean)
                )
            );
            const featureInfo = getOpentypeFeatureInfo();
            const defaultOnFeatures = new Set(featureInfo.default_on);
            const descriptions = featureInfo.descriptions;
            const allDiscretionary = new Set([
                ...featureInfo.default_on,
                ...featureInfo.default_off
            ]);
            const allFeatures = sourceFeatureTags.filter((tag: string) =>
                allDiscretionary.has(tag)
            );

            const sourceStylisticSetNames = collectSourceStylisticSetNames(
                fontModel.features.features as Array<[string, unknown]>
            );

            // Get table locations / availability from current editing font subset.
            let editingFontFeatures: Set<string> = new Set();
            let editingFeaturesWithTables: Record<string, string[]> = {};
            let stylisticSetNames: Record<string, string> = {};
            if (this.editingFontBytes) {
                try {
                    const editingFeaturesWithTablesJson =
                        get_font_features_with_tables(this.editingFontBytes);
                    editingFeaturesWithTables = JSON.parse(
                        editingFeaturesWithTablesJson
                    );
                    editingFontFeatures = new Set(
                        Object.keys(editingFeaturesWithTables)
                    );
                    console.log(
                        '[Features]',
                        'Editing font features with tables:',
                        editingFeaturesWithTables
                    );
                } catch (error) {
                    console.warn(
                        '[Features]',
                        'Could not get editing font features:',
                        error
                    );
                }
                try {
                    stylisticSetNames = parseStylisticSetNamesJson(
                        get_stylistic_set_names(this.editingFontBytes)
                    );
                    console.log(
                        '[Features]',
                        'Compiled stylistic set names:',
                        stylisticSetNames
                    );
                } catch (error) {
                    console.warn(
                        '[Features]',
                        'Could not get stylistic set names:',
                        error
                    );
                }
            }

            const selectedLangFeatures = this.getFeaturesForSelection(
                this.compiledLanguageSystems
            );

            // Build feature list with metadata and availability
            const featureList = allFeatures.map((tag: string) => {
                const { description, hasCustomName } = resolveFeatureUiName(
                    tag,
                    descriptions[tag] || tag,
                    stylisticSetNames,
                    sourceStylisticSetNames
                );
                const availableInSubset =
                    editingFontFeatures.size > 0
                        ? editingFontFeatures.has(tag)
                        : true;
                const availableForLanguage =
                    selectedLangFeatures === null
                        ? true
                        : selectedLangFeatures.has(tag);
                const availableInEditingFont =
                    availableInSubset && availableForLanguage;
                const unavailableReason = !availableInSubset
                    ? 'Not available in current subset'
                    : !availableForLanguage
                      ? `Not available for ${this.getSelectedLanguageSystemLabel()}`
                      : '';

                const inferredTables = fontModel.analyzeFeatureTables(tag);
                const defaultTables: string[] = [];
                if (inferredTables.hasGSUB) {
                    defaultTables.push('GSUB');
                }
                if (inferredTables.hasGPOS) {
                    defaultTables.push('GPOS');
                }

                const tables =
                    editingFeaturesWithTables[tag] ||
                    (availableInSubset ? defaultTables : []);

                return {
                    tag: tag,
                    defaultOn: defaultOnFeatures.has(tag),
                    description: description,
                    hasCustomName: hasCustomName,
                    availableInEditingFont: availableInEditingFont,
                    unavailableReason,
                    tables
                };
            });

            // Sort features by source order, with compile-time features appended
            return this.sortFeaturesBySourceOrder(featureList);
        } catch (error) {
            console.error('[Features]', 'Failed to get features:', error);
            return [];
        }
    }

    async updateFeaturesUI() {
        if (!this.featuresSection) {
            console.warn('[Features]', 'Features section not created yet');
            return;
        }

        const generation = ++this.renderGeneration;
        const { groups: languageGroups } = this.getLanguageSystemGroups();
        const showLanguagePicker = hasNonTrivialLanguageSystems(languageGroups);
        const canValidateLanguageSelection = this.editingFontBytes !== null;
        if (
            canValidateLanguageSelection &&
            (!showLanguagePicker ||
                !this.isSelectionInGroups(
                    this.languageSelection,
                    languageGroups
                ))
        ) {
            const wasNonAuto = this.languageSelection.kind !== 'auto';
            this.languageSelection = { kind: 'auto' };
            if (wasNonAuto) {
                if (this.languageSelect) {
                    this.languageSelect.value = encodeLanguageSystemSelection(
                        this.languageSelection
                    );
                }
                this.call('change');
            }
        }

        const features = await this.getDiscretionaryFeatures();
        if (generation !== this.renderGeneration) {
            return;
        }
        console.log('[Features]', 'Updating features');

        const isFirstLoad = !this.hasLoadedFontFeatures;
        this.hasLoadedFontFeatures = true;
        if (features.length === 0 && !showLanguagePicker) {
            console.log(
                '[Features]',
                'No discretionary features or language systems found in font'
            );
            this.defaultFeatureSettings = {};
            if (!isFirstLoad) {
                this.featureSettings = {};
            }
            this.featureAvailabilityInEditingSubset = {};
            if (
                this.lastRenderedFeaturesSignature !== '' ||
                this.featuresSection.childNodes.length > 0
            ) {
                requestAnimationFrame(() => {
                    if (generation !== this.renderGeneration) {
                        return;
                    }
                    this.featuresSection!.innerHTML = '';
                    this.featureResetButton = null;
                    this.languageSelect = null;
                    this.lastRenderedFeaturesSignature = '';
                });
            }
            this.call('updated');
            return; // No discretionary features or language picker
        }

        const currentTags = new Set<string>(
            features.map((feature: any) => feature.tag)
        );
        const nextDefaults: Record<string, boolean> = {};
        features.forEach((feature: any) => {
            nextDefaults[feature.tag] = feature.defaultOn;
            if (this.featureSettings[feature.tag] === undefined) {
                this.featureSettings[feature.tag] = feature.defaultOn;
            }
        });
        this.defaultFeatureSettings = nextDefaults;
        if (!isFirstLoad) {
            for (const tag of Object.keys(this.featureSettings)) {
                if (!currentTags.has(tag)) {
                    delete this.featureSettings[tag];
                }
            }
        }

        const languageSignature = showLanguagePicker
            ? `lang:${encodeLanguageSystemSelection(this.languageSelection)}|` +
              languageGroups
                  .map(
                      (g) =>
                          `${g.script}:${g.languages.map((l) => l.tag).join(',')}`
                  )
                  .join(';')
            : 'lang:hidden';
        const featuresSignature =
            languageSignature +
            '\n' +
            features
                .map((feature: any) => {
                    const tables = feature.tables || [];
                    const gsub = tables.includes('GSUB') ? '1' : '0';
                    const gpos = tables.includes('GPOS') ? '1' : '0';
                    const isAvailable =
                        feature.availableInEditingFont !== false ? '1' : '0';
                    const defaultOn = feature.defaultOn ? '1' : '0';
                    const customName = feature.hasCustomName ? '1' : '0';
                    const desc = String(feature.description ?? '').split(
                        ' - '
                    )[0];
                    const reason = feature.unavailableReason || '';
                    return `${feature.tag}|${isAvailable}|${defaultOn}|${gsub}${gpos}|${customName}|${desc}|${reason}`;
                })
                .join('\n');

        if (
            this.lastRenderedFeaturesSignature === featuresSignature &&
            this.featuresSection.childNodes.length > 0
        ) {
            this.featureAvailabilityInEditingSubset = {};
            features.forEach((feature: any) => {
                this.featureAvailabilityInEditingSubset[feature.tag] =
                    feature.availableInEditingFont !== false;
            });
            this.syncFeatureButtonEnabledClasses();
            this.updateFeatureResetButton();
            this.call('updated');
            return;
        }

        // Build content off-screen first, then swap in one operation
        const tempContainer = document.createElement('div');
        tempContainer.innerHTML =
            '<div class="editor-section-header">' +
            '<div class="editor-section-title" style="margin:0">OpenType Features</div>' +
            (features.length > 0
                ? '<button class="feature-reset-button" style="font-size:11px;opacity:0.5;pointer-events:none" disabled>Reset</button>'
                : '') +
            '</div>';
        const resetButton = tempContainer.querySelector(
            '.feature-reset-button'
        ) as HTMLButtonElement | null;
        if (resetButton) {
            resetButton.addEventListener('click', () => {
                this.resetFeaturesToDefaults();
            });
        }

        let languageSelect: HTMLSelectElement | null = null;
        if (showLanguagePicker) {
            const pickerRow = document.createElement('div');
            pickerRow.className = 'editor-language-picker-row';

            const select = document.createElement('select');
            select.className = 'editor-language-picker';
            select.setAttribute(
                'aria-label',
                'OpenType writing script and language'
            );

            const autoOption = document.createElement('option');
            autoOption.value = 'auto';
            autoOption.textContent = 'Default (Auto)';
            select.appendChild(autoOption);

            for (const group of languageGroups) {
                const optgroup = document.createElement('optgroup');
                optgroup.label =
                    group.scriptName === group.script
                        ? group.script
                        : `${group.scriptName} (${group.script})`;

                for (const lang of group.languages) {
                    const option = document.createElement('option');
                    if (lang.tag === 'dflt') {
                        option.value = encodeLanguageSystemSelection({
                            kind: 'script_default',
                            script: group.script
                        });
                        option.textContent = 'Default (dflt)';
                    } else {
                        option.value = encodeLanguageSystemSelection({
                            kind: 'language',
                            script: group.script,
                            language: lang.tag
                        });
                        option.textContent =
                            lang.name === lang.tag
                                ? lang.tag
                                : `${lang.name} (${lang.tag})`;
                    }
                    optgroup.appendChild(option);
                }
                select.appendChild(optgroup);
            }

            select.value = encodeLanguageSystemSelection(
                this.languageSelection
            );
            select.addEventListener('change', () => {
                this.setLanguageSelection(
                    decodeLanguageSystemSelection(select.value)
                );
            });

            pickerRow.appendChild(select);
            tempContainer.appendChild(pickerRow);
            languageSelect = select;
        }

        this.featureAvailabilityInEditingSubset = {};
        features.forEach((feature: any) => {
            const isAvailable = feature.availableInEditingFont !== false;
            this.featureAvailabilityInEditingSubset[feature.tag] = isAvailable;

            const featureRow = document.createElement('div');
            featureRow.className = isAvailable
                ? 'editor-feature-row'
                : 'editor-feature-row unavailable';
            featureRow.style.fontSize = '12px';

            const tables = feature.tables || [];
            const tableIndicator = document.createElement('div');
            tableIndicator.className = 'feature-table-indicator';
            for (const tableName of ['GSUB', 'GPOS']) {
                const dot = document.createElement('div');
                const present = tables.includes(tableName);
                dot.style.cssText = `width:4px;height:4px;border-radius:50%;background-color:var(--text-primary);opacity:${present ? '0.7' : '0.1'}`;
                if (present) dot.title = tableName;
                tableIndicator.appendChild(dot);
            }

            const tagButton = document.createElement('button');
            tagButton.className = 'editor-feature-tag-button tag-button';
            tagButton.setAttribute('data-feature-tag', feature.tag);
            tagButton.textContent = feature.tag;
            tagButton.classList.toggle(
                'enabled',
                this.featureSettings[feature.tag]
            );
            if (!isAvailable) {
                tagButton.disabled = true;
                tagButton.title =
                    feature.unavailableReason ||
                    'Not available in current subset';
            }
            tagButton.addEventListener('click', () => {
                if (!isAvailable) return;
                this.featureSettings[feature.tag] =
                    !this.featureSettings[feature.tag];
                tagButton.classList.toggle(
                    'enabled',
                    this.featureSettings[feature.tag]
                );
                this.updateFeatureResetButton();
                this.call('change');
            });

            const descSpan = document.createElement('span');
            descSpan.className = feature.hasCustomName
                ? 'editor-feature-description tag-description custom-name'
                : 'editor-feature-description tag-description';
            descSpan.textContent = feature.description.split(' - ')[0];

            featureRow.append(tableIndicator, tagButton, descSpan);
            tempContainer.appendChild(featureRow);
        });

        // Swap content in one frame to prevent flicker
        requestAnimationFrame(() => {
            if (generation !== this.renderGeneration) {
                return;
            }
            this.featuresSection!.replaceChildren(...tempContainer.childNodes);
            this.featureResetButton = resetButton;
            this.languageSelect = languageSelect;
            this.lastRenderedFeaturesSignature = featuresSignature;
            this.syncFeatureButtonEnabledClasses();
            this.updateFeatureResetButton();
        });

        this.call('updated');
        console.log('[Features]', `Created ${features.length} feature buttons`);
    }

    updateFeatureResetButton() {
        if (!this.featureResetButton) return;
        const isNonDefault = Object.keys(this.featureSettings).some(
            (tag) =>
                this.featureSettings[tag] !== this.defaultFeatureSettings[tag]
        );
        this.featureResetButton.style.opacity = isNonDefault ? '1' : '0.5';
        this.featureResetButton.style.pointerEvents = isNonDefault
            ? 'auto'
            : 'none';
        this.featureResetButton.disabled = !isNonDefault;
    }

    syncFeatureButtonEnabledClasses(): void {
        if (!this.featuresSection) {
            return;
        }

        const buttons =
            this.featuresSection.querySelectorAll<HTMLButtonElement>(
                'button[data-feature-tag]'
            );
        buttons.forEach((button) => {
            const tag = button.getAttribute('data-feature-tag');
            if (!tag) {
                return;
            }
            button.classList.toggle(
                'enabled',
                this.featureSettings[tag] === true
            );
        });
    }

    /**
     * Apply the exact enabled-tag set to featureSettings.
     * Tags not in the list are turned off. Unknown requested tags stay on
     * so URL restore and assistant updates work before the sidebar exists.
     * Unavailable (greyed) buttons still receive the preference so reload
     * can reshape with those features and a later subset can pick them up.
     */
    applyEnabledFeatureTags(featureTags: string[]): boolean {
        const requestedFeatures = new Set(featureTags);
        let changed = false;

        for (const tag of requestedFeatures) {
            if (this.featureSettings[tag] !== true) {
                this.featureSettings[tag] = true;
                changed = true;
            }
        }

        for (const tag of Object.keys(this.featureSettings)) {
            const shouldEnable = requestedFeatures.has(tag);
            if (this.featureSettings[tag] !== shouldEnable) {
                this.featureSettings[tag] = shouldEnable;
                changed = true;
            }
        }

        this.syncFeatureButtonEnabledClasses();
        this.updateFeatureResetButton();
        return changed;
    }

    async setEnabledFeatures(featureTags: string[]): Promise<void> {
        if (!this.featuresSection) {
            throw new Error('OpenType features UI is not ready');
        }

        let buttons = Array.from(
            this.featuresSection.querySelectorAll<HTMLButtonElement>(
                'button[data-feature-tag]'
            )
        );

        if (buttons.length === 0) {
            await this.updateFeaturesUI();
            await new Promise<void>((resolve) => {
                requestAnimationFrame(() => resolve());
            });
            buttons = Array.from(
                this.featuresSection.querySelectorAll<HTMLButtonElement>(
                    'button[data-feature-tag]'
                )
            );
        }

        const changed = this.applyEnabledFeatureTags(featureTags);
        if (changed) {
            this.call('change');
        }
    }

    resetFeaturesToDefaults() {
        // Drop any non-default/unknown feature tags (e.g. URL restore or
        // assistant requests) so Reset truly returns to font defaults.
        for (const tag of Object.keys(this.featureSettings)) {
            if (!(tag in this.defaultFeatureSettings)) {
                delete this.featureSettings[tag];
            }
        }
        // Reset all known features to their default states
        Object.keys(this.defaultFeatureSettings).forEach((tag) => {
            this.featureSettings[tag] = this.defaultFeatureSettings[tag];
        });

        this.syncFeatureButtonEnabledClasses();
        this.updateFeatureResetButton();
        this.call('change');
    }

    getHarfBuzzFeatures() {
        // Build HarfBuzz feature string from feature settings
        // Format: "liga=1,dlig=0,kern=1" or undefined if no features
        const featureParts: string[] = [];

        for (const [tag, enabled] of Object.entries(this.featureSettings)) {
            featureParts.push(`${tag}=${enabled ? 1 : 0}`);
        }

        // Return undefined if no features (allows HarfBuzz to use defaults)
        return featureParts.length > 0 ? featureParts.join(',') : undefined;
    }
}
