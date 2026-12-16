/**
 * CompileFilter host (Contract 3). Plugins are Python entry points.
 * `filter_drawing` and `filter_font` run on an isolated `Font.copy()` clone
 * with zero Babelfont JSON serialization. `setup`, `takedown`, and
 * `onGuideChange` see the live font.
 */

import { writePluginSettingValue } from './babelfont-model';
import { processCommittedEdit } from './compiled-edit-funnel';
import { fingerprintFontJsonParts } from './font-json-fingerprint';
import { isReadOnlyFontError } from './glyph-canvas/edit-refusal-notice';
import { runHostPythonAsync } from './skills/host-python';

const { waitForFontEditorReady } = require('./editor-startup-ready.js');

const COMPILE_FILTERS_KEY = 'com.counterpunch.compile-filters';

export interface CompileFilterInfo {
    id: string;
    name: string;
    description: string;
    hasDrawing: boolean;
    hasPropagated: boolean;
    hasFont: boolean;
    hasSetup: boolean;
    hasTakedown: boolean;
    hasGuide: boolean;
}

export interface GuideChange {
    kind: 'position' | 'rename' | 'remove' | 'scope';
    scope: 'station' | 'drawing';
    stationId?: string;
    name?: string;
    pos?: { x?: number; y?: number; angle?: number };
    previous?: { x?: number; y?: number; name?: string };
}

type CachedAnchorShift = {
    glyph: string;
    drawingId: string;
    dx: number;
};

export type CompileFilterCacheState =
    | { kind: 'empty'; epoch: number }
    | {
          kind: 'warm';
          epoch: number;
          featureKeyHash: string;
          features: string;
          anchorShifts?: CachedAnchorShift[];
          fontRef?: WeakRef<object> | null;
          changeVersion?: number;
          activeIdsKey?: string;
          subsetKey?: string;
      };

let discoveredFilters: CompileFilterInfo[] | null = null;
let discoveryPromise: Promise<CompileFilterInfo[]> | null = null;
let compileFilterCacheState: CompileFilterCacheState = {
    kind: 'empty',
    epoch: 0
};

export function isCompileFilterDiscoveryInFlight(): boolean {
    return discoveryPromise !== null;
}

export function getCompileFilterCacheState(): Readonly<CompileFilterCacheState> {
    return Object.freeze({ ...compileFilterCacheState });
}

type CompileFilterPyodide = {
    runPythonAsync(code: string): Promise<unknown>;
    globals?: {
        has?: (name: string) => boolean;
        get?: (name: string) => unknown;
    };
};

type CompileFilterFontDrawing = {
    id?: string;
    is_background?: boolean;
    station?: { type?: string; master?: string };
    location?: Record<string, number>;
    anchors?: Array<{ name?: string; x?: number; y?: number }>;
    format_specific?: Record<string, unknown>;
    toCompileJSON?: () => Record<string, unknown>;
    toJSON?: () => Record<string, unknown>;
    setPluginSetting?: (
        pluginId: string,
        settingId: string,
        value: unknown
    ) => void;
};

interface CompileFilterFontGlyph {
    name: string;
    exported?: boolean;
    category?: string;
    codepoints?: number[];
    drawings?: CompileFilterFontDrawing[];
}

interface CompileFilterFontModel {
    upm?: number;
    axes?: unknown[];
    features?: unknown;
    format_specific?: Record<string, unknown>;
    stations?: Array<{
        id?: string;
        guides?: Array<{ name?: string }>;
        removeGuide?: (index: number) => void;
    }>;
    glyphs?: CompileFilterFontGlyph[];
    getPluginSetting?: (pluginId: string, settingId: string) => unknown;
    toJSON?: () => Record<string, unknown>;
}

interface CompileFilterPatchSyncBridge {
    beginTransaction: (
        label: string,
        glyph: null,
        meta: {
            compileChangeSource: string;
            compileEditType: string | null;
        }
    ) => void;
    endTransaction: () => void;
    abortTransaction?: (options?: {
        restoreModel?: boolean;
        glyphNames?: Iterable<string>;
    }) => void;
}

interface CompileFilterRunResult {
    drawings: Record<string, unknown>;
    features: string;
    anchorShifts?: CachedAnchorShift[];
}

function pyodide(): CompileFilterPyodide | null {
    return (
        (
            window as unknown as {
                pyodide?: CompileFilterPyodide;
            }
        ).pyodide ?? null
    );
}

function currentFontModel(): CompileFilterFontModel | undefined {
    return (window as unknown as { currentFontModel?: CompileFilterFontModel })
        .currentFontModel;
}

function patchSyncBridge(): CompileFilterPatchSyncBridge | undefined {
    return (
        window as unknown as {
            patchSyncEngine?: CompileFilterPatchSyncBridge;
        }
    ).patchSyncEngine;
}

async function withPatchSyncTransaction<T>(
    label: string,
    compileEditType: string | null,
    fn: (tx: { abort: () => void }) => Promise<T> | T
): Promise<{ result: T; hadBridge: boolean }> {
    const bridge = patchSyncBridge();
    bridge?.beginTransaction(label, null, {
        compileChangeSource: 'compile-filter',
        compileEditType
    });
    let aborted = false;
    const abortOrEnd = () => {
        if (typeof bridge?.abortTransaction === 'function') {
            bridge.abortTransaction({ restoreModel: true });
        } else {
            bridge?.endTransaction();
        }
    };
    try {
        const result = await fn({
            abort: () => {
                aborted = true;
            }
        });
        if (aborted) {
            abortOrEnd();
        } else {
            bridge?.endTransaction();
        }
        return { result, hadBridge: Boolean(bridge) };
    } catch (error) {
        abortOrEnd();
        throw error;
    }
}

async function runCompileFiltersPython(
    payloadJson: string
): Promise<CompileFilterRunResult> {
    const raw = await runHostPythonAsync(
        `_cp_compile_filters_run(${pythonString(payloadJson)})`
    );
    return JSON.parse(String(raw)) as CompileFilterRunResult;
}

function hasPythonGlobal(
    python: CompileFilterPyodide | null,
    name: string
): boolean {
    const globals = python?.globals;
    if (!globals) {
        return false;
    }
    if (typeof globals.has === 'function') {
        return globals.has(name);
    }
    if (typeof globals.get === 'function') {
        const value = globals.get(name);
        if (value === undefined) {
            return false;
        }
        const proxy = value as { destroy?: () => void };
        proxy?.destroy?.();
        return true;
    }
    return false;
}

function pythonString(value: string): string {
    return JSON.stringify(value);
}

const LEGACY_PLUGIN_IDS: Record<string, string> = {
    harakat: 'de.yanone.harakat'
};
let previousPluginIds = new Map<string, string>();

export function rememberPluginIdAliases(
    plugins: Array<{ types?: { pluginId: string }[]; previousIds?: string[] }>
): void {
    const next = new Map<string, string>();
    for (const plugin of plugins) {
        const current = plugin.types?.find((type) => type.pluginId)?.pluginId;
        if (!current) continue;
        for (const previous of plugin.previousIds || [])
            next.set(previous, current);
    }
    previousPluginIds = next;
}

export function canonicalPluginId(id: string): string {
    return previousPluginIds.get(id) || LEGACY_PLUGIN_IDS[id] || id;
}

export interface CompileFilterLink {
    id: string;
    active: boolean;
}

function isCompileFilterRecord(
    value: unknown
): value is { id?: unknown; active?: unknown } {
    return !!value && typeof value === 'object' && !Array.isArray(value);
}

export function linkedCompileFilters(
    font:
        | {
              format_specific?: Record<string, unknown>;
          }
        | null
        | undefined
): CompileFilterLink[] {
    const stored = font?.format_specific?.[COMPILE_FILTERS_KEY];
    if (!Array.isArray(stored)) {
        return [];
    }
    const links: CompileFilterLink[] = [];
    for (const item of stored) {
        if (!isCompileFilterRecord(item) || typeof item.id !== 'string') {
            continue;
        }
        const id = canonicalPluginId(item.id);
        if (!id) {
            continue;
        }
        links.push({ id, active: item.active === true });
    }
    return links;
}

export function linkedCompileFilterIds(
    font:
        | {
              format_specific?: Record<string, unknown>;
          }
        | null
        | undefined
): string[] {
    return linkedCompileFilters(font).map((link) => link.id);
}

export function activeCompileFilterIds(
    font:
        | {
              format_specific?: Record<string, unknown>;
          }
        | null
        | undefined
): string[] {
    return linkedCompileFilters(font)
        .filter((link) => link.active)
        .map((link) => link.id);
}

export function setLinkedCompileFilters(
    font: { format_specific?: Record<string, unknown> },
    links: CompileFilterLink[]
): void {
    if (!font.format_specific || typeof font.format_specific !== 'object') {
        font.format_specific = {};
    }
    font.format_specific[COMPILE_FILTERS_KEY] = links.map((link) => ({
        id: canonicalPluginId(link.id),
        active: link.active === true
    }));
}

export function discoveredCompileFilters(): CompileFilterInfo[] {
    return discoveredFilters ? discoveredFilters.slice() : [];
}

export async function discoverCompileFilters(): Promise<CompileFilterInfo[]> {
    if (discoveryPromise) {
        return discoveryPromise;
    }
    const python = pyodide();
    if (!python || !hasPythonGlobal(python, '_cp_compile_filters_discover')) {
        return discoveredCompileFilters();
    }
    let run!: Promise<CompileFilterInfo[]>;
    run = (async (): Promise<CompileFilterInfo[]> => {
        try {
            const raw = await runHostPythonAsync(
                '_cp_compile_filters_discover()'
            );
            const parsed = JSON.parse(String(raw)) as CompileFilterInfo[];
            if (!Array.isArray(parsed)) {
                return discoveredCompileFilters();
            }
            const nextFilters = parsed.map((item) => ({
                ...item,
                name:
                    typeof item.name === 'string' && item.name.trim()
                        ? item.name.trim()
                        : item.id,
                description:
                    typeof item.description === 'string'
                        ? item.description.trim()
                        : ''
            }));
            discoveredFilters = nextFilters;
            window.dispatchEvent(new CustomEvent('compilefiltersregistered'));
            return nextFilters.slice();
        } finally {
            if (discoveryPromise === run) {
                discoveryPromise = null;
            }
        }
    })();
    discoveryPromise = run;
    return run;
}

export async function ensureCompileFiltersDiscovered(): Promise<
    CompileFilterInfo[]
> {
    if (discoveredFilters !== null) {
        return discoveredFilters.slice();
    }
    if (discoveryPromise) {
        return discoveryPromise;
    }
    return discoverCompileFilters();
}

const legacyGuidesRetiredFor = new WeakSet<object>();

function retireHarakatGuides(font: {
    stations?: Array<{
        guides?: Array<{ name?: string }>;
        removeGuide?: (index: number) => void;
    }>;
}): void {
    for (const station of font.stations || []) {
        const guides = station.guides || [];
        for (let index = guides.length - 1; index >= 0; index -= 1) {
            if (guides[index]?.name === 'min_top_harakat') {
                station.removeGuide?.(index);
            }
        }
    }
}

export const HARAKAT_PLUGIN_ID = 'de.yanone.harakat';
const HARAKAT_LEGACY_PLUGIN_ID = 'harakat';

function harakatSetting(
    font: {
        getPluginSetting?: (pluginId: string, settingId: string) => unknown;
    },
    settingId: string
): unknown {
    return (
        font.getPluginSetting?.(HARAKAT_PLUGIN_ID, settingId) ??
        font.getPluginSetting?.(HARAKAT_LEGACY_PLUGIN_ID, settingId)
    );
}

export function ensureHarakatMinimums(font: {
    upm?: number;
    stations?: Array<{ id?: string }>;
    getPluginSetting?: (pluginId: string, settingId: string) => unknown;
    format_specific?: Record<string, unknown>;
}): void {
    const stored = harakatSetting(font, 'minimum_by_master');
    const settings =
        stored && typeof stored === 'object'
            ? { ...(stored as Record<string, number>) }
            : {};
    const fallback = Number(font.upm || 1000) / 2;
    let changed = false;
    for (const station of font.stations || []) {
        if (!station.id || settings[station.id] != null) {
            continue;
        }
        settings[station.id] = fallback;
        changed = true;
    }
    if (changed) {
        writePluginSettingValue(
            font,
            HARAKAT_PLUGIN_ID,
            'minimum_by_master',
            settings
        );
    }
}

export async function retireLegacyCompileFilterGuides(): Promise<void> {
    const font = currentFontModel();
    if (!font || legacyGuidesRetiredFor.has(font)) {
        return;
    }
    if (window.cloudPlugin?.canMutateCurrentAsset?.() === false) {
        return;
    }
    const hasLegacyGuide = (font.stations || []).some((station) =>
        (station.guides || []).some(
            (guide) => guide?.name === 'min_top_harakat'
        )
    );
    if (!hasLegacyGuide) {
        legacyGuidesRetiredFor.add(font);
        return;
    }
    legacyGuidesRetiredFor.add(font);
    try {
        await withPatchSyncTransaction('Remove Harakat guides', null, () => {
            retireHarakatGuides(font);
        });
    } catch (error) {
        legacyGuidesRetiredFor.delete(font);
        throw error;
    }
}

async function runCompileFilterLifecycleHook(
    hookName: '_cp_compile_filter_setup' | '_cp_compile_filter_takedown',
    pluginId: string
): Promise<void> {
    if (
        !hasPythonGlobal(pyodide(), hookName) &&
        typeof window.ensurePyodideReady === 'function'
    ) {
        await window.ensurePyodideReady();
    }
    const python = pyodide();
    if (!python || !hasPythonGlobal(python, hookName)) {
        return;
    }
    await runHostPythonAsync(`${hookName}(${pythonString(pluginId)})`);
}

export async function setupCompileFilter(pluginId: string): Promise<void> {
    await runCompileFilterLifecycleHook('_cp_compile_filter_setup', pluginId);
}

export async function takedownCompileFilter(pluginId: string): Promise<void> {
    await runCompileFilterLifecycleHook(
        '_cp_compile_filter_takedown',
        pluginId
    );
}

export function invalidateCompileFilterCache(): void {
    compileFilterCacheState = {
        kind: 'empty',
        epoch: compileFilterCacheState.epoch + 1
    };
    cachedSubstRules = null;
}

async function recompileAfterCompileFilterChange(): Promise<void> {
    invalidateCompileFilterCache();
    await processCommittedEdit('compile-filter', null, {
        forceTrigger: true,
        waitForCompletion: true
    });
}

export async function onCompileFilterGuideChange(
    change: GuideChange
): Promise<boolean> {
    const font = currentFontModel();
    const ids = activeCompileFilterIds(font);
    const python = pyodide();
    if (
        !python ||
        ids.length === 0 ||
        !hasPythonGlobal(python, '_cp_compile_filter_guide')
    ) {
        return false;
    }
    const filters = await ensureCompileFiltersDiscovered();
    if (currentFontModel() !== font) {
        return false;
    }
    // The setting write is nested in here. A guide stamp does not compile,
    // so this commit does not stack a second compile on the one below.
    const { result: wrote } = await withPatchSyncTransaction(
        'Compile filter guide',
        'guide',
        async (tx) => {
            let changed = false;
            for (const info of filters) {
                if (!ids.includes(info.id) || !info.hasGuide) {
                    continue;
                }
                if (currentFontModel() !== font) {
                    tx.abort();
                    return false;
                }
                const raw = await runHostPythonAsync(
                    `_cp_compile_filter_guide(${pythonString(info.id)}, ${pythonString(JSON.stringify(change))})`
                );
                if (currentFontModel() !== font) {
                    tx.abort();
                    return false;
                }
                if (raw === true || String(raw) === 'True') {
                    changed = true;
                }
            }
            return changed;
        }
    );
    if (wrote && currentFontModel() === font) {
        await recompileAfterCompileFilterChange();
    }
    return wrote;
}

const SUBST_CLOSURE_TAGS = new Set([
    'ccmp',
    'isol',
    'init',
    'medi',
    'fina',
    'locl',
    'rlig'
]);

let cachedSubstRules: {
    entries: Array<[string, string]>;
    adjacency: Map<string, string[]>;
} | null = null;

function parsedSubstRulesForFeatures(
    features: { features?: Array<[string, { code?: string }]> } | undefined
): Map<string, string[]> {
    const entries: Array<[string, string]> = [];
    for (const feature of features?.features || []) {
        if (!Array.isArray(feature)) {
            continue;
        }
        const tag = String(feature[0]);
        if (!SUBST_CLOSURE_TAGS.has(tag)) {
            continue;
        }
        entries.push([tag, feature[1]?.code || '']);
    }
    if (
        cachedSubstRules &&
        cachedSubstRules.entries.length === entries.length &&
        cachedSubstRules.entries.every(
            ([tag, code], idx) =>
                tag === entries[idx][0] && code === entries[idx][1]
        )
    ) {
        return cachedSubstRules.adjacency;
    }
    const adjacency = new Map<string, string[]>();
    for (const [, code] of entries) {
        for (const line of code.split('\n')) {
            const stripped = line.trim();
            if (!stripped || stripped.startsWith('#')) {
                continue;
            }
            const match = stripped.match(/^sub\s+(\S+)\s+by\s+(.+?);?\s*$/);
            if (!match) {
                continue;
            }
            const input = match[1];
            const outputs = match[2]
                .replace(/;$/, '')
                .split(/\s+/)
                .filter((part) => part.length > 0);
            if (outputs.length === 0) {
                continue;
            }
            const existing = adjacency.get(input);
            if (existing) {
                existing.push(...outputs);
            } else {
                adjacency.set(input, outputs);
            }
        }
    }
    cachedSubstRules = { entries, adjacency };
    return adjacency;
}

export function glyphNamesClosedBySubstitutions(
    features: { features?: Array<[string, { code?: string }]> } | undefined,
    roots: Set<string>,
    known: { has(name: string): boolean }
): Set<string> {
    const closed = new Set(roots);
    const adjacency = parsedSubstRulesForFeatures(features);
    if (adjacency.size === 0) {
        return closed;
    }
    const queue = Array.from(roots);
    for (let idx = 0; idx < queue.length; idx += 1) {
        const outputs = adjacency.get(queue[idx]);
        if (!outputs) {
            continue;
        }
        for (const output of outputs) {
            if (known.has(output) && !closed.has(output)) {
                closed.add(output);
                queue.push(output);
            }
        }
    }
    return closed;
}

export interface TransientAnchor {
    pluginId?: string;
    name: string;
    x: number;
    y: number;
    defaultX?: number;
}

export async function queryTransientAnchors(
    glyphName: string,
    drawingId: string
): Promise<TransientAnchor[]> {
    if (!glyphName || !drawingId) {
        return [];
    }
    // Glyph windows ask before fonteditor.py has defined the helpers.
    try {
        await waitForFontEditorReady();
    } catch {
        return [];
    }
    const python = pyodide();
    if (
        !python ||
        !hasPythonGlobal(python, '_cp_compile_filter_transient_anchors')
    ) {
        return [];
    }
    try {
        await retireLegacyCompileFilterGuides();
    } catch (error) {
        if (!isReadOnlyFontError(error)) {
            throw error;
        }
    }
    await ensureCompileFiltersDiscovered();
    const raw = await runHostPythonAsync(
        `_cp_compile_filter_transient_anchors(${pythonString(glyphName)}, ${pythonString(drawingId)})`
    );
    const parsed = JSON.parse(String(raw)) as TransientAnchor[];
    return Array.isArray(parsed) ? parsed : [];
}

function applyTransientAnchorDecision(
    change: {
        glyphName: string;
        drawingId: string;
        stationId: string;
    },
    decision: {
        y?: number;
        x?: number;
        clearX?: boolean;
        stationId?: string;
    }
): void {
    const font = currentFontModel();
    if (!font) {
        return;
    }
    if (typeof decision.y === 'number') {
        const stationId = decision.stationId || change.stationId;
        const stored = harakatSetting(font, 'minimum_by_master');
        const next =
            stored && typeof stored === 'object'
                ? {
                      ...(stored as Record<string, number>),
                      [stationId]: decision.y
                  }
                : { [stationId]: decision.y };
        writePluginSettingValue(
            font,
            HARAKAT_PLUGIN_ID,
            'minimum_by_master',
            next
        );
    }
    if (decision.clearX !== true && typeof decision.x !== 'number') {
        return;
    }
    const glyph = font.glyphs?.find((item) => item.name === change.glyphName);
    const drawing = glyph?.drawings?.find(
        (item) => item.id === change.drawingId
    );
    if (!drawing) {
        return;
    }
    writePluginSettingValue(
        drawing,
        HARAKAT_PLUGIN_ID,
        'anchor_x',
        decision.clearX ? null : decision.x
    );
}

export async function commitTransientAnchor(change: {
    pluginId: string;
    name: string;
    glyphName: string;
    drawingId: string;
    stationId: string;
    x: number;
    y: number;
    defaultX: number;
}): Promise<boolean> {
    if (!hasPythonGlobal(pyodide(), '_cp_compile_filter_transient_anchor')) {
        return false;
    }
    const fontBefore = currentFontModel();
    const { result: wroteResult, hadBridge } = await withPatchSyncTransaction(
        'Move Harakat anchor',
        null,
        async (tx) => {
            const wrote = await runHostPythonAsync(
                `_cp_compile_filter_transient_anchor(${pythonString(JSON.stringify(change))})`
            );
            if (currentFontModel() !== fontBefore) {
                tx.abort();
                return false;
            }
            const decision = JSON.parse(String(wrote)) as {
                ok?: boolean;
                y?: number;
                x?: number;
                clearX?: boolean;
                stationId?: string;
            };
            const ok = decision.ok !== false;
            applyTransientAnchorDecision(change, decision);
            if (ok) {
                invalidateCompileFilterCache();
            }
            return ok;
        }
    );
    if (!hadBridge && wroteResult) {
        await recompileAfterCompileFilterChange();
    }
    return wroteResult;
}

function shiftCompileLayerX(
    data: {
        anchors?: Array<{ name?: string; x?: number }>;
        shapes?: Array<{
            reference?: string;
            transform?: number[] | { translation?: number[] };
        }>;
    },
    dx: number
): void {
    let shiftedAnchor = false;
    for (const anchor of data.anchors || []) {
        if (anchor?.name === 'top') {
            anchor.x = Number(anchor.x || 0) + dx;
            shiftedAnchor = true;
        }
    }
    if (shiftedAnchor) {
        return;
    }
    for (const shape of data.shapes || []) {
        if (!shape?.reference) {
            continue;
        }
        const transform = shape.transform;
        if (Array.isArray(transform) && transform.length >= 6) {
            transform[4] = Number(transform[4] || 0) + dx;
            continue;
        }
        if (transform && !Array.isArray(transform)) {
            if (!Array.isArray(transform.translation)) {
                transform.translation = [0, 0];
            }
            transform.translation[0] =
                Number(transform.translation[0] || 0) + dx;
        }
    }
}

type AnchorShiftDrawingData = {
    anchors?: Array<{ name?: string; x?: number }>;
    shapes?: Array<{
        reference?: string;
        transform?: number[] | { translation?: number[] };
    }>;
};

type AnchorShiftGlyph = {
    name: string;
    drawings?: Array<{
        id?: string;
        toCompileJSON?: () => AnchorShiftDrawingData;
        toJSON?: () => AnchorShiftDrawingData;
    }>;
};

function anchorShiftDrawingUpdates(
    font: {
        glyphs?: AnchorShiftGlyph[];
    },
    shifts: Array<{ glyph: string; drawingId: string; dx: number }> | undefined,
    glyphMap?: Map<string, AnchorShiftGlyph>
): Array<{ glyphName: string; layerId: string; layerData: unknown }> {
    const updates = [];
    const lookupMap =
        glyphMap ??
        (shifts && shifts.length > 1 && font.glyphs
            ? new Map(font.glyphs.map((item) => [item.name, item]))
            : undefined);
    for (const shift of shifts || []) {
        if (!shift.dx) {
            continue;
        }
        const glyph = lookupMap
            ? lookupMap.get(shift.glyph)
            : font.glyphs?.find((item) => item.name === shift.glyph);
        const drawing = glyph?.drawings?.find(
            (item) => item.id === shift.drawingId
        );
        const serialize =
            typeof drawing?.toCompileJSON === 'function'
                ? () => drawing.toCompileJSON!()
                : typeof drawing?.toJSON === 'function'
                  ? () => drawing.toJSON!()
                  : null;
        if (!serialize) {
            continue;
        }
        // Physical compile JSON (`toCompileJSON`) preserves automatic `=+/-=`
        // sidebearing offsets when sent through Rust's preview overlay lane.
        const data = serialize();
        shiftCompileLayerX(data, shift.dx);
        updates.push({
            glyphName: shift.glyph,
            layerId: shift.drawingId,
            layerData: data
        });
    }
    return updates;
}

function drawingUpdatesFromMap(
    rawDrawings: Record<string, unknown> | undefined
): Array<{ glyphName: string; layerId: string; layerData: unknown }> {
    const updates: Array<{
        glyphName: string;
        layerId: string;
        layerData: unknown;
    }> = [];
    for (const [key, layerData] of Object.entries(rawDrawings || {})) {
        const sep = key.indexOf('\u001f');
        if (sep <= 0 || sep >= key.length - 1) {
            continue;
        }
        updates.push({
            glyphName: key.slice(0, sep),
            layerId: key.slice(sep + 1),
            layerData
        });
    }
    return updates;
}

export function hasActiveCompileFilters(
    font: unknown = currentFontModel()
): boolean {
    return Boolean(font && activeCompileFilterIds(font).length > 0);
}

export type PreparedCompileFiltersResult = {
    drawingUpdates: Array<{
        glyphName: string;
        layerId: string;
        layerData: unknown;
    }>;
    features: string;
};

export function prepareCompileFilters(
    glyphNames: string[] | null,
    options?: { bypassChangeVersionCache?: boolean }
): PreparedCompileFiltersResult | Promise<PreparedCompileFiltersResult> {
    const font = currentFontModel();
    const ids = activeCompileFilterIds(font);
    if (!font || ids.length === 0) {
        return { drawingUpdates: [], features: '' };
    }
    return prepareCompileFiltersAsync(font, ids, glyphNames, options);
}

async function prepareCompileFiltersAsync(
    font: NonNullable<ReturnType<typeof currentFontModel>>,
    ids: string[],
    glyphNames: string[] | null,
    options?: { bypassChangeVersionCache?: boolean }
): Promise<PreparedCompileFiltersResult> {
    if (
        !hasPythonGlobal(pyodide(), '_cp_compile_filters_run') &&
        typeof window.ensurePyodideReady === 'function'
    ) {
        await window.ensurePyodideReady();
    }
    if (!hasPythonGlobal(pyodide(), '_cp_compile_filters_run')) {
        return { drawingUpdates: [], features: '' };
    }
    const filters = await ensureCompileFiltersDiscovered();
    const active = filters.filter((info) => ids.includes(info.id));
    if (active.length === 0) {
        return { drawingUpdates: [], features: '' };
    }
    const needsDrawingData = active.some((info) => info.hasDrawing);
    const activeIds = active.map((info) => info.id);
    const activeIdsKey = activeIds.join(',');
    const subsetKey =
        glyphNames && glyphNames.length > 0
            ? Array.from(new Set(glyphNames)).sort().join('\u001f')
            : '*';
    const openedFont = window.fontManager?.currentFont;
    const currentChangeVersion =
        openedFont?.fontModel === font &&
        typeof openedFont.changeVersion === 'number'
            ? openedFont.changeVersion
            : null;
    // Uncommitted live previews mutate the in-memory model before changeVersion
    // increments on commit; bypass the O(1) changeVersion shortcut so live
    // frames run against the live model and stay 100% point-identical to commit.
    const hasUncommittedPreview =
        options?.bypassChangeVersionCache === true ||
        Boolean(
            window.glyphCanvas?.outlineEditor?.draggingSomething ||
            window.glyphCanvas?.outlineEditor?.hasPendingKeyboardPreviewCommit?.()
        );
    if (
        !hasUncommittedPreview &&
        !needsDrawingData &&
        currentChangeVersion !== null &&
        compileFilterCacheState.kind === 'warm' &&
        compileFilterCacheState.fontRef?.deref() === font &&
        compileFilterCacheState.changeVersion === currentChangeVersion &&
        compileFilterCacheState.activeIdsKey === activeIdsKey &&
        compileFilterCacheState.subsetKey === subsetKey
    ) {
        return {
            drawingUpdates: anchorShiftDrawingUpdates(
                font,
                compileFilterCacheState.anchorShifts
            ),
            features: compileFilterCacheState.features
        };
    }
    const selected = new Set(glyphNames || []);
    const glyphs = new Map(
        (font.glyphs || []).map((glyph) => [glyph.name, glyph])
    );
    if (selected.size > 0) {
        for (const name of glyphNamesClosedBySubstitutions(
            font.features as {
                features?: Array<[string, { code?: string }]>;
            },
            selected,
            glyphs
        )) {
            selected.add(name);
        }
    }
    const subsetGlyphNames: string[] = [];
    for (const glyph of font.glyphs || []) {
        if (glyph.exported === false) {
            continue;
        }
        if (selected.size === 0 || selected.has(glyph.name)) {
            subsetGlyphNames.push(glyph.name);
        }
    }

    // CompileFilter Contract 3: pass only active plugin IDs and the subset
    // glyph names; Python runs filter_drawing / filter_font directly on an
    // isolated Font.copy() clone with zero Babelfont JSON serialization.
    const shiftGlyphMap = glyphs as unknown as Map<string, AnchorShiftGlyph>;
    const featureKeyHash = fingerprintFontJsonParts([
        activeIdsKey,
        '\u001f',
        subsetKey,
        '\u001f',
        String(currentChangeVersion ?? ''),
        '\u001f',
        JSON.stringify(
            font.format_specific?.['com.counterpunch.plugin-settings'] ?? null
        )
    ]);
    const fastPathMeta =
        !hasUncommittedPreview && currentChangeVersion !== null
            ? {
                  fontRef: new WeakRef(font),
                  changeVersion: currentChangeVersion,
                  activeIdsKey,
                  subsetKey
              }
            : undefined;
    if (
        !hasUncommittedPreview &&
        !needsDrawingData &&
        compileFilterCacheState.kind === 'warm' &&
        compileFilterCacheState.fontRef?.deref() === font &&
        compileFilterCacheState.featureKeyHash === featureKeyHash
    ) {
        if (fastPathMeta) {
            compileFilterCacheState = {
                ...compileFilterCacheState,
                ...fastPathMeta
            };
        }
        return {
            drawingUpdates: anchorShiftDrawingUpdates(
                font,
                compileFilterCacheState.anchorShifts,
                shiftGlyphMap
            ),
            features: compileFilterCacheState.features
        };
    }
    const startEpoch = compileFilterCacheState.epoch;
    const payloadJson = JSON.stringify({
        ids: activeIds,
        subset: subsetGlyphNames
    });
    const parsed = await runCompileFiltersPython(payloadJson);
    const features = parsed.features || '';
    if (
        !hasUncommittedPreview &&
        compileFilterCacheState.epoch === startEpoch &&
        !needsDrawingData &&
        Object.keys(parsed.drawings || {}).length === 0
    ) {
        compileFilterCacheState = {
            kind: 'warm',
            epoch: startEpoch,
            featureKeyHash,
            features,
            anchorShifts: parsed.anchorShifts,
            fontRef: new WeakRef(font),
            ...fastPathMeta
        };
    }
    const drawingUpdates = drawingUpdatesFromMap(parsed.drawings);
    const byKey = new Map<
        string,
        { glyphName: string; layerId: string; layerData: unknown }
    >();
    for (const upd of drawingUpdates) {
        byKey.set(`${upd.glyphName}\u001f${upd.layerId}`, upd);
    }
    const unmatchedShifts: CachedAnchorShift[] = [];
    for (const shift of parsed.anchorShifts || []) {
        if (!shift.dx) continue;
        const existing = byKey.get(`${shift.glyph}\u001f${shift.drawingId}`);
        if (
            existing &&
            existing.layerData &&
            typeof existing.layerData === 'object'
        ) {
            shiftCompileLayerX(
                existing.layerData as Parameters<typeof shiftCompileLayerX>[0],
                shift.dx
            );
        } else {
            unmatchedShifts.push(shift);
        }
    }
    if (unmatchedShifts.length > 0) {
        drawingUpdates.push(
            ...anchorShiftDrawingUpdates(font, unmatchedShifts, shiftGlyphMap)
        );
    }
    return {
        drawingUpdates,
        features
    };
}

declare global {
    interface Window {
        compileFilterHost?: {
            onGuideCommitted: (change: GuideChange) => Promise<boolean>;
            commitTransientAnchor: (change: {
                pluginId: string;
                name: string;
                glyphName: string;
                drawingId: string;
                stationId: string;
                x: number;
                y: number;
                defaultX: number;
            }) => Promise<boolean>;
            queryTransientAnchors: (
                glyphName: string,
                drawingId: string
            ) => Promise<TransientAnchor[]>;
            discover: () => Promise<CompileFilterInfo[]>;
            invalidate: () => void;
        };
    }
}

window.compileFilterHost = {
    onGuideCommitted: onCompileFilterGuideChange,
    commitTransientAnchor,
    queryTransientAnchors,
    discover: discoverCompileFilters,
    invalidate: invalidateCompileFilterCache
};
