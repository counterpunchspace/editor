/**
 * CompileFilter host. Plugins are Python entry points. The JSON compile hooks
 * see Babelfont JSON. setup, takedown, and onGuideChange see the live font.
 */

import {
    DecomposedAffineTransform,
    writePluginSettingValue
} from './babelfont-model';
import { processCommittedEdit } from './compiled-edit-funnel';
import { fingerprintFontJsonParts } from './font-json-fingerprint';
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

interface DrawingJob {
    glyphName: string;
    drawing: Record<string, unknown>;
    inherited?: Record<string, { x: number; y: number }>;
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

export type CompileFilterDiscoveryState =
    | { kind: 'idle' }
    | {
          kind: 'discovering';
          promise: Promise<CompileFilterInfo[]>;
          previousFilters: CompileFilterInfo[];
      }
    | { kind: 'ready'; filters: CompileFilterInfo[] };

let discoveryState: CompileFilterDiscoveryState = { kind: 'idle' };
let compileFilterCacheState: CompileFilterCacheState = {
    kind: 'empty',
    epoch: 0
};

export function getCompileFilterDiscoveryState(): Readonly<CompileFilterDiscoveryState> {
    return Object.freeze({ ...discoveryState });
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

function pyodide(): CompileFilterPyodide | null {
    return (
        (
            window as unknown as {
                pyodide?: CompileFilterPyodide;
            }
        ).pyodide ?? null
    );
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

function currentDiscoveredFilters(): CompileFilterInfo[] {
    if (discoveryState.kind === 'ready') {
        return discoveryState.filters;
    }
    if (discoveryState.kind === 'discovering') {
        return discoveryState.previousFilters;
    }
    return [];
}

export function discoveredCompileFilters(): CompileFilterInfo[] {
    return currentDiscoveredFilters().slice();
}

function getCurrentDiscoveryState(): CompileFilterDiscoveryState {
    return discoveryState;
}

export async function discoverCompileFilters(): Promise<CompileFilterInfo[]> {
    if (discoveryState.kind === 'discovering') {
        return discoveryState.promise;
    }
    const python = pyodide();
    if (!python || !hasPythonGlobal(python, '_cp_compile_filters_discover')) {
        return discoveredCompileFilters();
    }
    const previousFilters = currentDiscoveredFilters();
    let run!: Promise<CompileFilterInfo[]>;
    run = (async (): Promise<CompileFilterInfo[]> => {
        try {
            const raw = await runHostPythonAsync(
                '_cp_compile_filters_discover()'
            );
            const parsed = JSON.parse(String(raw)) as CompileFilterInfo[];
            if (!Array.isArray(parsed)) {
                discoveryState =
                    previousFilters.length > 0
                        ? { kind: 'ready', filters: previousFilters }
                        : { kind: 'idle' };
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
            discoveryState = { kind: 'ready', filters: nextFilters };
            window.dispatchEvent(new CustomEvent('compilefiltersregistered'));
            return nextFilters.slice();
        } catch (error) {
            const current = getCurrentDiscoveryState();
            if (current.kind === 'discovering' && current.promise === run) {
                discoveryState =
                    previousFilters.length > 0
                        ? { kind: 'ready', filters: previousFilters }
                        : { kind: 'idle' };
            }
            throw error;
        }
    })();
    discoveryState = {
        kind: 'discovering',
        promise: run,
        previousFilters
    };
    return run;
}

export async function ensureCompileFiltersDiscovered(): Promise<
    CompileFilterInfo[]
> {
    if (discoveryState.kind === 'ready') {
        return discoveryState.filters.slice();
    }
    if (discoveryState.kind === 'discovering') {
        return discoveryState.promise;
    }
    return discoverCompileFilters();
}

let legacyGuidesRetiredFor: unknown = null;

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
    const font = (
        window as unknown as {
            currentFontModel?: {
                stations?: Array<{
                    guides?: Array<{ name?: string }>;
                    removeGuide?: (index: number) => void;
                }>;
            };
        }
    ).currentFontModel;
    if (!font || legacyGuidesRetiredFor === font) {
        return;
    }
    legacyGuidesRetiredFor = font;
    const hasLegacyGuide = (font.stations || []).some((station) =>
        (station.guides || []).some(
            (guide) => guide?.name === 'min_top_harakat'
        )
    );
    if (!hasLegacyGuide) {
        return;
    }
    const bridge = (
        window as unknown as {
            patchSyncEngine?: {
                beginTransaction: (
                    label: string,
                    glyph: null,
                    meta: {
                        compileChangeSource: string;
                        compileEditType: null;
                    }
                ) => void;
                endTransaction: () => void;
            };
        }
    ).patchSyncEngine;
    bridge?.beginTransaction('Remove Harakat guides', null, {
        compileChangeSource: 'compile-filter',
        compileEditType: null
    });
    try {
        retireHarakatGuides(font);
    } finally {
        bridge?.endTransaction();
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
    const font = (
        window as unknown as {
            currentFontModel?: { format_specific?: Record<string, unknown> };
        }
    ).currentFontModel;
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
    const bridge = (
        window as unknown as {
            patchSyncEngine?: {
                beginTransaction: (
                    label: string,
                    glyph: null,
                    meta: {
                        compileChangeSource: string;
                        compileEditType: string | null;
                    }
                ) => void;
                endTransaction: () => void;
            };
        }
    ).patchSyncEngine;
    // The setting write is nested in here. A guide stamp does not compile,
    // so this commit does not stack a second compile on the one below.
    bridge?.beginTransaction('Compile filter guide', null, {
        compileChangeSource: 'compile-filter',
        compileEditType: 'guide'
    });
    let wrote = false;
    try {
        for (const info of filters) {
            if (!ids.includes(info.id) || !info.hasGuide) {
                continue;
            }
            const raw = await runHostPythonAsync(
                `_cp_compile_filter_guide(${pythonString(info.id)}, ${pythonString(JSON.stringify(change))})`
            );
            if (raw === true || String(raw) === 'True') {
                wrote = true;
            }
        }
    } finally {
        bridge?.endTransaction();
    }
    if (wrote) {
        await recompileAfterCompileFilterChange();
    }
    return wrote;
}

function componentDepth(
    glyphName: string,
    glyphs: Map<string, { drawings?: Array<Record<string, unknown>> }>,
    seen: Set<string>,
    memo?: Map<string, number>
): number {
    if (seen.has(glyphName)) {
        return 0;
    }
    const cached = memo?.get(glyphName);
    if (cached !== undefined) {
        return cached;
    }
    const glyph = glyphs.get(glyphName);
    if (!glyph) {
        return 0;
    }
    seen.add(glyphName);
    let best = 0;
    for (const drawing of glyph.drawings || []) {
        const shapes = [
            ...((drawing.shapes as Array<{ reference?: string }> | undefined) ||
                []),
            ...((drawing.components as
                Array<{ reference?: string }> | undefined) || [])
        ];
        for (const shape of shapes) {
            if (shape.reference) {
                best = Math.max(
                    best,
                    1 + componentDepth(shape.reference, glyphs, seen, memo)
                );
            }
        }
    }
    seen.delete(glyphName);
    memo?.set(glyphName, best);
    return best;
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

const VOWEL_CODEPOINTS = new Set<number>([
    ...Array.from({ length: 0x0656 - 0x064b }, (_, index) => 0x064b + index),
    0x065a,
    0x065b,
    0x0670
]);

type InkGlyph = {
    name: string;
    codepoints?: number[];
    drawings?: Array<{
        anchors?: Array<{ name?: string }>;
        station?: { master?: string };
        data?: { shapes?: RawShape[] };
    }>;
};

type RawNode = { x?: number; y?: number };
type RawShape = {
    nodes?: RawNode[];
    reference?: string;
    transform?: unknown;
    Path?: { nodes?: RawNode[] };
    Component?: { reference?: string; transform?: unknown };
};

function isAboveVowel(glyph: InkGlyph): boolean {
    const codepoints = glyph.codepoints || [];
    if (
        !codepoints.some((codepoint) => VOWEL_CODEPOINTS.has(Number(codepoint)))
    ) {
        return false;
    }
    return (glyph.drawings || []).some((drawing) =>
        (drawing.anchors || []).some((anchor) => anchor.name === '_top')
    );
}

function shapeNodes(shape: RawShape): RawNode[] | null {
    if (Array.isArray(shape.nodes)) {
        return shape.nodes;
    }
    if (Array.isArray(shape.Path?.nodes)) {
        return shape.Path.nodes;
    }
    return null;
}

function shapeComponent(
    shape: RawShape
): { reference: string; transform?: unknown } | null {
    if (typeof shape.reference === 'string') {
        return { reference: shape.reference, transform: shape.transform };
    }
    if (typeof shape.Component?.reference === 'string') {
        return {
            reference: shape.Component.reference,
            transform: shape.Component.transform
        };
    }
    return null;
}

function shapeMatrix(transform: unknown): number[] | null {
    if (!transform) {
        return null;
    }
    if (Array.isArray(transform)) {
        return transform.length >= 6 ? transform : null;
    }
    try {
        return DecomposedAffineTransform.toAffine(
            transform as Parameters<
                typeof DecomposedAffineTransform.toAffine
            >[0]
        );
    } catch {
        return null;
    }
}

const IDENTITY_Y = (_x: number, y: number): number => y;

function drawingInkBounds(
    drawing: InkGlyph['drawings'] extends Array<infer T> | undefined
        ? T
        : never,
    glyphName: string,
    glyphs: Map<string, InkGlyph>,
    seen: Set<string>,
    apply: (x: number, y: number) => number = IDENTITY_Y,
    memo?: Map<string, { yMin: number; yMax: number } | undefined>,
    cycleFlag?: { sawCycle: boolean }
): { yMin: number; yMax: number } | undefined {
    if (seen.has(glyphName)) {
        if (cycleFlag) {
            cycleFlag.sawCycle = true;
        }
        return undefined;
    }
    const isIdentity = apply === IDENTITY_Y;
    const stationId = drawing.station?.master;
    const memoKey =
        memo && isIdentity ? `${glyphName}\u001f${stationId ?? ''}` : null;
    if (memoKey !== null && memo!.has(memoKey)) {
        return memo!.get(memoKey);
    }
    seen.add(glyphName);
    const localCycleFlag = { sawCycle: false };
    try {
        let yMin: number | undefined;
        let yMax: number | undefined;
        const consider = (x: number, y: number) => {
            const transformed = apply(x, y);
            if (!Number.isFinite(transformed)) {
                return;
            }
            if (yMin === undefined || transformed < yMin) {
                yMin = transformed;
            }
            if (yMax === undefined || transformed > yMax) {
                yMax = transformed;
            }
        };
        for (const shape of drawing.data?.shapes || []) {
            const nodes = shapeNodes(shape);
            if (nodes) {
                for (const node of nodes) {
                    const y = node?.y;
                    if (typeof y === 'number') {
                        consider(node.x || 0, y);
                    }
                }
                continue;
            }
            const component = shapeComponent(shape);
            if (!component) {
                continue;
            }
            if (seen.has(component.reference)) {
                localCycleFlag.sawCycle = true;
                continue;
            }
            const referenced = glyphs.get(component.reference);
            const referencedDrawing =
                (referenced?.drawings || []).find(
                    (item) => item.station?.master === stationId
                ) || referenced?.drawings?.[0];
            if (!referencedDrawing) {
                continue;
            }
            const matrix = shapeMatrix(component.transform);
            let nested: { yMin: number; yMax: number } | undefined;
            if (
                isIdentity &&
                matrix &&
                matrix[1] === 0 &&
                matrix[3] === 1 &&
                Number.isFinite(matrix[5] || 0)
            ) {
                // Pure Y translation: reuse identity-transform memo entry for the component.
                const dy = matrix[5] || 0;
                const rawNested = drawingInkBounds(
                    referencedDrawing,
                    component.reference,
                    glyphs,
                    seen,
                    IDENTITY_Y,
                    memo,
                    localCycleFlag
                );
                if (rawNested) {
                    nested = {
                        yMin: rawNested.yMin + dy,
                        yMax: rawNested.yMax + dy
                    };
                }
            } else {
                const nestedApply = matrix
                    ? (x: number, y: number) =>
                          apply(
                              matrix[0] * x + matrix[2] * y + (matrix[4] || 0),
                              matrix[1] * x + matrix[3] * y + (matrix[5] || 0)
                          )
                    : apply;
                nested = drawingInkBounds(
                    referencedDrawing,
                    component.reference,
                    glyphs,
                    seen,
                    nestedApply,
                    memo,
                    localCycleFlag
                );
            }
            if (!nested) {
                continue;
            }
            if (yMin === undefined || nested.yMin < yMin) {
                yMin = nested.yMin;
            }
            if (yMax === undefined || nested.yMax > yMax) {
                yMax = nested.yMax;
            }
        }
        const result =
            yMin === undefined || yMax === undefined
                ? undefined
                : { yMin, yMax };
        if (memoKey !== null && !localCycleFlag.sawCycle) {
            memo!.set(memoKey, result);
        }
        if (localCycleFlag.sawCycle && cycleFlag) {
            cycleFlag.sawCycle = true;
        }
        return result;
    } finally {
        seen.delete(glyphName);
    }
}

function pluginSettingsRecord(drawing: {
    format_specific?: Record<string, unknown>;
}): { format_specific?: Record<string, unknown> } {
    const bag = drawing.format_specific?.['com.counterpunch.plugin-settings'];
    if (!bag || typeof bag !== 'object') {
        return {};
    }
    return {
        format_specific: {
            'com.counterpunch.plugin-settings': bag
        }
    };
}

function componentRecords(drawing: { data?: { shapes?: RawShape[] } }): {
    components?: Array<{ reference: string; matrix: number[] }>;
} {
    const components: Array<{ reference: string; matrix: number[] }> = [];
    for (const shape of drawing.data?.shapes || []) {
        const component = shapeComponent(shape);
        if (!component) {
            continue;
        }
        components.push({
            reference: component.reference,
            matrix: shapeMatrix(component.transform) || [1, 0, 0, 1, 0, 0]
        });
    }
    return components.length > 0 ? { components } : {};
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
    await retireLegacyCompileFilterGuides();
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
    const font = (
        window as unknown as {
            currentFontModel?: {
                glyphs?: Array<{
                    name?: string;
                    drawings?: Array<{
                        id?: string;
                        format_specific?: Record<string, unknown>;
                        setPluginSetting?: (
                            pluginId: string,
                            settingId: string,
                            value: unknown
                        ) => void;
                    }>;
                }>;
                getPluginSetting?: (
                    pluginId: string,
                    settingId: string
                ) => unknown;
                format_specific?: Record<string, unknown>;
            };
        }
    ).currentFontModel;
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
    const bridge = (
        window as unknown as {
            patchSyncEngine?: {
                beginTransaction: (
                    label: string,
                    glyph: null,
                    meta: {
                        compileChangeSource: string;
                        compileEditType: null;
                    }
                ) => void;
                endTransaction: () => void;
            };
        }
    ).patchSyncEngine;
    bridge?.beginTransaction('Move Harakat anchor', null, {
        compileChangeSource: 'compile-filter',
        compileEditType: null
    });
    let wroteResult = false;
    try {
        const wrote = await runHostPythonAsync(
            `_cp_compile_filter_transient_anchor(${pythonString(JSON.stringify(change))})`
        );
        const decision = JSON.parse(String(wrote)) as {
            ok?: boolean;
            y?: number;
            x?: number;
            clearX?: boolean;
            stationId?: string;
        };
        wroteResult = decision.ok !== false;
        applyTransientAnchorDecision(change, decision);
        if (wroteResult) {
            invalidateCompileFilterCache();
        }
    } finally {
        bridge?.endTransaction();
    }
    if (!bridge && wroteResult) {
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

function anchorOnlyDrawingRecord(drawing: {
    id?: string;
    is_background?: boolean;
    station?: { type?: string; master?: string };
    location?: Record<string, number>;
    anchors?: Array<{ name?: string; x?: number; y?: number }>;
}): Record<string, unknown> {
    return {
        id: drawing.id,
        is_background: drawing.is_background === true,
        master: drawing.station
            ? { type: drawing.station.type, master: drawing.station.master }
            : undefined,
        location: drawing.location ? { ...drawing.location } : undefined,
        anchors: (drawing.anchors || [])
            .filter((anchor) => Boolean(anchor.name))
            .map((anchor) => ({
                name: anchor.name,
                x: Number(anchor.x) || 0,
                y: Number(anchor.y) || 0
            })),
        ...pluginSettingsRecord(
            drawing as {
                format_specific?: Record<string, unknown>;
            }
        ),
        ...componentRecords(drawing as { data?: { shapes?: RawShape[] } })
    };
}

function compileFilterStationRecord(station: unknown): Record<string, unknown> {
    if (!station || typeof station !== 'object') {
        return {};
    }
    const raw = station as Record<string, unknown>;
    const record: Record<string, unknown> = {};
    for (const key of [
        'id',
        'name',
        'location',
        'metrics',
        'active',
        'format_specific',
        'custom_ot_values'
    ]) {
        if (raw[key] !== undefined) {
            record[key] = raw[key];
        }
    }
    return record;
}

function drawingRecord(drawing: {
    toCompileJSON?: () => Record<string, unknown>;
    toJSON?: () => Record<string, unknown>;
    id?: string;
    computedAnchors?: () => Record<string, { x: number; y: number }>;
}): Record<string, unknown> {
    if (typeof drawing.toCompileJSON === 'function') {
        return drawing.toCompileJSON();
    }
    if (typeof drawing.toJSON === 'function') {
        return drawing.toJSON();
    }
    return JSON.parse(JSON.stringify(drawing)) as Record<string, unknown>;
}

export async function prepareCompileFilters(
    glyphNames: string[] | null
): Promise<{
    drawingUpdates: Array<{
        glyphName: string;
        layerId: string;
        layerData: unknown;
    }>;
    features: string;
}> {
    const font = (
        window as unknown as {
            currentFontModel?: {
                format_specific?: Record<string, unknown>;
                glyphs?: Array<{
                    name: string;
                    exported?: boolean;
                    category?: string;
                    codepoints?: number[];
                    drawings?: Array<{
                        id?: string;
                        is_background?: boolean;
                        toJSON?: () => Record<string, unknown>;
                        computedAnchors?: () => Record<
                            string,
                            { x: number; y: number }
                        >;
                    }>;
                }>;
                stations?: unknown[];
                axes?: unknown[];
                features?: unknown;
                upm?: number;
                toJSON?: () => Record<string, unknown>;
            };
        }
    ).currentFontModel;
    const ids = activeCompileFilterIds(font);
    if (!font || ids.length === 0) {
        return { drawingUpdates: [], features: '' };
    }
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
    // Layer hooks need outlines. Font-only hooks (Harakat) need anchors,
    // names, and codepoints, and serializing every outline on each edit
    // dominated compile time.
    const needsDrawingData = active.some(
        (info) => info.hasDrawing || info.hasPropagated
    );
    const activeIds = active.map((info) => info.id);
    const activeIdsKey = activeIds.join(',');
    const subsetKey =
        glyphNames && glyphNames.length > 0
            ? Array.from(new Set(glyphNames)).sort().join('\u001f')
            : '*';
    const openedFont = (
        window as unknown as {
            fontManager?: {
                currentFont?: { fontModel?: unknown; changeVersion?: number };
            };
        }
    ).fontManager?.currentFont;
    const currentChangeVersion =
        openedFont?.fontModel === font &&
        typeof openedFont.changeVersion === 'number'
            ? openedFont.changeVersion
            : null;
    if (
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
    const wantsAnchors = active.some((info) => info.hasPropagated);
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
    const included = (font.glyphs || []).filter((glyph) => {
        if (glyph.exported === false) {
            return false;
        }
        return selected.size === 0 || selected.has(glyph.name);
    });
    const jobs: Array<{
        glyphName: string;
        depth: number;
        drawing: DrawingJob['drawing'];
        inherited?: DrawingJob['inherited'];
    }> = [];
    const serializedDrawingRecords = new Map<object, Record<string, unknown>>();
    if (needsDrawingData) {
        const depthByGlyph = new Map<string, number>();
        const seen = new Set<string>();
        for (const glyph of included) {
            const depth = componentDepth(
                glyph.name,
                glyphs,
                seen,
                depthByGlyph
            );
            for (const drawing of glyph.drawings || []) {
                if (drawing.is_background) {
                    continue;
                }
                const record = drawingRecord(drawing);
                serializedDrawingRecords.set(drawing, record);
                jobs.push({
                    glyphName: glyph.name,
                    depth,
                    drawing: record,
                    inherited: wantsAnchors
                        ? drawing.computedAnchors?.() || {}
                        : undefined
                });
            }
        }
        jobs.sort((left, right) => left.depth - right.depth);
    }

    const inkGlyphs = glyphs as Map<string, InkGlyph>;
    const inkBoundsSeen = new Set<string>();
    const inkBoundsMemo = new Map<
        string,
        { yMin: number; yMax: number } | undefined
    >();
    const includedNames = new Set(included.map((glyph) => glyph.name));
    const boundsOnly = (font.glyphs || []).filter(
        (glyph) =>
            glyph.exported !== false &&
            isAboveVowel(glyph as InkGlyph) &&
            !includedNames.has(glyph.name)
    );
    const drawingJson = (
        glyph: (typeof included)[number],
        boundsOnlyGlyph: boolean
    ) => {
        const aboveVowel = boundsOnlyGlyph || isAboveVowel(glyph as InkGlyph);
        return {
            name: glyph.name,
            exported: glyph.exported,
            category: glyph.category,
            codepoints: glyph.codepoints,
            ...(boundsOnlyGlyph ? { boundsOnly: true } : {}),
            layers: (glyph.drawings || []).map((drawing) => {
                const record =
                    needsDrawingData && !boundsOnlyGlyph
                        ? (serializedDrawingRecords.get(drawing) ??
                          drawingRecord(drawing))
                        : anchorOnlyDrawingRecord(
                              drawing as {
                                  id?: string;
                                  is_background?: boolean;
                                  station?: { type?: string; master?: string };
                                  location?: Record<string, number>;
                                  anchors?: Array<{
                                      name?: string;
                                      x?: number;
                                      y?: number;
                                  }>;
                              }
                          );
                if (!aboveVowel) {
                    return record;
                }
                const bounds = drawingInkBounds(
                    drawing as InkGlyph['drawings'] extends
                        Array<infer T> | undefined
                        ? T
                        : never,
                    glyph.name,
                    inkGlyphs,
                    inkBoundsSeen,
                    IDENTITY_Y,
                    inkBoundsMemo
                );
                return bounds === undefined
                    ? record
                    : { ...record, yMin: bounds.yMin, yMax: bounds.yMax };
            })
        };
    };

    const fontJson = {
        upm: font.upm,
        masters: (font.stations || []).map(compileFilterStationRecord),
        axes: font.axes,
        features: font.features,
        format_specific: font.format_specific,
        glyphs: [
            ...included.map((glyph) => drawingJson(glyph, false)),
            ...boundsOnly.map((glyph) => drawingJson(glyph, true))
        ]
    };
    const shiftGlyphMap = glyphs as unknown as Map<string, AnchorShiftGlyph>;
    if (!needsDrawingData) {
        const fontJsonStr = JSON.stringify(fontJson);
        const featureKeyHash = fingerprintFontJsonParts([
            activeIdsKey,
            '\u001f',
            fontJsonStr
        ]);
        const fastPathMeta =
            currentChangeVersion !== null
                ? {
                      fontRef: new WeakRef(font),
                      changeVersion: currentChangeVersion,
                      activeIdsKey,
                      subsetKey
                  }
                : undefined;
        if (
            compileFilterCacheState.kind === 'warm' &&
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
        const payloadJson = `{"ids":${JSON.stringify(activeIds)},"font":${fontJsonStr},"drawings":[]}`;
        const raw = await runHostPythonAsync(
            `_cp_compile_filters_run(${pythonString(payloadJson)})`
        );
        const parsed = JSON.parse(String(raw)) as {
            drawings: Record<string, unknown>;
            features: string;
            anchorShifts?: CachedAnchorShift[];
        };
        const features = parsed.features || '';
        if (compileFilterCacheState.epoch === startEpoch) {
            compileFilterCacheState = {
                kind: 'warm',
                epoch: startEpoch,
                featureKeyHash,
                features,
                anchorShifts: parsed.anchorShifts,
                ...fastPathMeta
            };
        }
        return {
            drawingUpdates: anchorShiftDrawingUpdates(
                font,
                parsed.anchorShifts,
                shiftGlyphMap
            ),
            features
        };
    }
    const payload = {
        ids: activeIds,
        font: fontJson,
        drawings: jobs.map((job) => ({
            glyphName: job.glyphName,
            drawing: job.drawing,
            inherited: job.inherited
        }))
    };
    const raw = await runHostPythonAsync(
        `_cp_compile_filters_run(${pythonString(JSON.stringify(payload))})`
    );
    const parsed = JSON.parse(String(raw)) as {
        drawings: Record<string, unknown>;
        features: string;
        anchorShifts?: Array<{
            glyph: string;
            drawingId: string;
            dx: number;
        }>;
    };

    const drawingUpdates: Array<{
        glyphName: string;
        layerId: string;
        layerData: unknown;
    }> = [];
    const drawingUpdatesByKey = new Map<
        string,
        { glyphName: string; layerId: string; layerData: unknown }
    >();
    for (const [key, drawingData] of Object.entries(parsed.drawings || {})) {
        const separator = key.indexOf('\u001f');
        if (separator <= 0 || separator >= key.length - 1) {
            continue;
        }
        const entry = {
            glyphName: key.slice(0, separator),
            layerId: key.slice(separator + 1),
            layerData: drawingData
        };
        drawingUpdates.push(entry);
        drawingUpdatesByKey.set(key, entry);
    }
    const unmergedShifts: Array<{
        glyph: string;
        drawingId: string;
        dx: number;
    }> = [];
    for (const shift of parsed.anchorShifts || []) {
        if (!shift.dx) {
            continue;
        }
        const existing = drawingUpdatesByKey.get(
            `${shift.glyph}\u001f${shift.drawingId}`
        );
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
            unmergedShifts.push(shift);
        }
    }
    if (unmergedShifts.length > 0) {
        drawingUpdates.push(
            ...anchorShiftDrawingUpdates(font, unmergedShifts, shiftGlyphMap)
        );
    }
    return { drawingUpdates, features: parsed.features || '' };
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
