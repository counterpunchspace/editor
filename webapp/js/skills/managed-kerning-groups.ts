/**
 * Managed kerning groups — bridges writing-script skill tables, Rust core
 * kerning-group planning/propagation, and the property panel status view.
 */

import type { Font } from '../babelfont-model';
import { cloneJsonValue, withSuppressedModelRecording } from '../model-helpers';
import {
    getRustDocMetaRevision,
    runRustComputePropagateBaseKerningGroups,
    runRustComputeReconcileKerningPairsForGroupChanges,
    runRustResolveAutomaticKerningTerminal,
    type RustKerningGroupPlan,
    type RustSkillKerningGroupHint
} from '../rust-doc-store';
import type { TransactionBufferedOperation } from '../patch-sync-engine';
import { ccmpShellNames } from './ccmp-shells';
import {
    extractKerningFeatureRoles,
    type GlyphFeatureKerningRole
} from './feature-code-reader';
import { skillManager, type SkillKerningGlyphInput } from './skill-manager';

const SKIP_LABELS =
    /^(Load font|Open font|Import font|Reload source|Convert to Counterpunch)\b/;

export type KerningGroupAutoMode = 'fill-missing' | 'replace-all';

export interface GlyphKerningGroupInspection {
    managed: boolean;
    status: 'auto' | 'manual';
    isManualOverride: boolean;
    expectedGroup: string | null;
    sourceLabel: string | null;
}

export interface FontKerningGroupPreflight {
    plan: RustKerningGroupPlan;
    skillHints: Record<string, RustSkillKerningGroupHint>;
    skipGlyphs: Set<string>;
}

function readDefaultZeroHint(font: Font): string | null {
    const raw = font.getPluginSetting?.(
        'space.counterpunch.languages',
        'standin_hints'
    );
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const zero = (raw as Record<string, unknown>).zero;
    return typeof zero === 'string' ? zero : null;
}

type CachedFeatureRolesEntry = {
    signature: string;
    roles: Map<string, GlyphFeatureKerningRole>;
};

const featureRolesCache = new WeakMap<Font, CachedFeatureRolesEntry>();

function computeKerningFeatureRolesSignature(
    font: Font,
    defaultZeroHint: string | null
): string {
    const zeroPart = defaultZeroHint ?? '';
    const handle = font.docHandle;
    if (typeof handle === 'number' && handle > 0) {
        const metaRev = getRustDocMetaRevision(handle);
        if (metaRev > 0) {
            return `rev:${handle}:${metaRev}\0z:${zeroPart}`;
        }
    }
    const features = font.features;
    if (typeof features === 'string') {
        return `str:${features}\0z:${zeroPart}`;
    }
    try {
        return `json:${JSON.stringify(features ?? null)}\0z:${zeroPart}`;
    } catch {
        return `uncached:${Math.random()}`;
    }
}

function getCachedKerningFeatureRoles(
    font: Font
): Map<string, GlyphFeatureKerningRole> {
    const defaultZeroHint = readDefaultZeroHint(font);
    const signature = computeKerningFeatureRolesSignature(
        font,
        defaultZeroHint
    );
    const cached = featureRolesCache.get(font);
    if (cached && cached.signature === signature) {
        return cached.roles;
    }
    const roles = extractKerningFeatureRoles(font.features, {
        defaultZeroHint
    });
    featureRolesCache.set(font, { signature, roles });
    return roles;
}

export function collectSkillKerningGlyphInputs(
    font: Font,
    onlyGlyphNames?: ReadonlySet<string> | null
): SkillKerningGlyphInput[] {
    const rolesByGlyph = getCachedKerningFeatureRoles(font);
    const inputs: SkillKerningGlyphInput[] = [];
    const pushGlyph = (glyph: {
        name?: string;
        codepoints?: number[];
        category?: unknown;
    }): void => {
        if (!glyph?.name) return;
        const role = rolesByGlyph.get(glyph.name);
        const item: SkillKerningGlyphInput = {
            name: glyph.name,
            codepoints: glyph.codepoints,
            category:
                typeof glyph.category === 'string' ? glyph.category : undefined
        };
        if (role?.tabular) item.tabular = true;
        if (role?.features?.length) item.features = role.features;
        if (role?.featureSource) item.featureSource = role.featureSource;
        inputs.push(item);
    };

    if (onlyGlyphNames) {
        if (typeof font.findGlyph === 'function') {
            for (const name of onlyGlyphNames) {
                const glyph = font.findGlyph(name);
                if (glyph) pushGlyph(glyph);
            }
            return inputs;
        }
        for (const glyph of font.glyphs || []) {
            if (!glyph?.name || !onlyGlyphNames.has(glyph.name)) continue;
            pushGlyph(glyph);
        }
        return inputs;
    }

    for (const glyph of font.glyphs || []) {
        pushGlyph(glyph);
    }
    return inputs;
}

function groupsMapEqual(
    left: Record<string, string[]> | undefined,
    right: Record<string, string[]> | undefined
): boolean {
    const a = left || {};
    const b = right || {};
    const aKeys = Object.keys(a).sort();
    const bKeys = Object.keys(b).sort();
    if (aKeys.length !== bKeys.length) return false;
    for (let i = 0; i < aKeys.length; i++) {
        const k = aKeys[i]!;
        if (k !== bKeys[i]) return false;
        const am = [...(a[k] || [])].sort().join('\0');
        const bm = [...(b[k] || [])].sort().join('\0');
        if (am !== bm) return false;
    }
    return true;
}

function collectChangedGroupMembers(
    oldGroups: unknown,
    newGroups: unknown
): Set<string> {
    const changed = new Set<string>();
    const mapOf = (value: unknown): Map<string, string> => {
        const out = new Map<string, string>();
        if (!value || typeof value !== 'object') return out;
        for (const [groupName, members] of Object.entries(
            value as Record<string, unknown>
        )) {
            if (!Array.isArray(members)) continue;
            for (const member of members) {
                if (typeof member === 'string' && member) {
                    out.set(member, groupName);
                }
            }
        }
        return out;
    };
    const prev = mapOf(oldGroups);
    const next = mapOf(newGroups);
    for (const [glyph, group] of prev) {
        if (next.get(glyph) !== group) changed.add(glyph);
    }
    for (const [glyph, group] of next) {
        if (prev.get(glyph) !== group) changed.add(glyph);
    }
    return changed;
}

function findGroupForGlyphInMap(
    groups: Record<string, string[]> | undefined,
    glyphName: string
): string | null {
    if (!groups) return null;
    const matches: string[] = [];
    for (const [groupName, members] of Object.entries(groups)) {
        if (Array.isArray(members) && members.includes(glyphName)) {
            matches.push(groupName);
        }
    }
    if (matches.length === 0) return null;
    matches.sort((a, b) => a.localeCompare(b));
    return matches[0]!;
}

function normalizeHintGroup(raw: string | undefined): string | null {
    if (!raw) return null;
    const cleaned = raw.trim().replace(/^@+/, '');
    return cleaned.length > 0 ? cleaned : null;
}

function valueHasComponentRef(value: unknown): boolean {
    if (!value || typeof value !== 'object') return false;
    if (Array.isArray(value)) {
        return value.some((item) => valueHasComponentRef(item));
    }
    const obj = value as Record<string, unknown>;
    if (typeof obj.reference === 'string' && obj.reference.length > 0) {
        return true;
    }
    if (Array.isArray(obj.shapes)) {
        return valueHasComponentRef(obj.shapes);
    }
    return false;
}

function isLayerComponentOrAlignmentOp(
    op: TransactionBufferedOperation
): boolean {
    const p = op.path;
    if (p.length < 4 || p[2] !== 'layers') return false;
    if (p.length === 4) {
        return (
            valueHasComponentRef(op.newValue) ||
            valueHasComponentRef(op.oldValue)
        );
    }
    if (p[4] === 'format_specific') {
        const key = p[5];
        if (typeof key === 'string') {
            return key.includes('alignment');
        }
        return true;
    }
    if (p[4] === 'shapes') {
        if (p.length >= 7 && p[6] === 'nodes') {
            return false;
        }
        if (p.length >= 7 && p[6] === 'format_specific') {
            const key = p[7];
            return typeof key !== 'string' || key.includes('alignment');
        }
        return (
            valueHasComponentRef(op.newValue) ||
            valueHasComponentRef(op.oldValue)
        );
    }
    return false;
}

function reconstructPreTransactionGroupsMap(
    currentMap: Record<string, string[]> | undefined,
    operations: readonly TransactionBufferedOperation[],
    head: 'first_kern_groups' | 'second_kern_groups'
): Record<string, string[]> | null {
    const matching = operations.filter((op) => op.path[0] === head);
    if (matching.length === 0) return null;
    let prev: Record<string, string[]> = cloneJsonValue(currentMap || {});
    for (let i = matching.length - 1; i >= 0; i--) {
        const op = matching[i]!;
        if (op.path.length === 1) {
            prev =
                op.oldValue && typeof op.oldValue === 'object'
                    ? cloneJsonValue(op.oldValue as Record<string, string[]>)
                    : {};
        } else if (op.path.length === 2) {
            const key = String(op.path[1]);
            if (op.oldValue === undefined) {
                delete prev[key];
            } else if (Array.isArray(op.oldValue)) {
                prev[key] = cloneJsonValue(op.oldValue as string[]);
            }
        } else if (op.path.length === 3) {
            const key = String(op.path[1]);
            const idx = Number(op.path[2]);
            if (!Number.isInteger(idx) || idx < 0) continue;
            const arr = Array.isArray(prev[key]) ? [...prev[key]!] : [];
            if (op.op === 'add') {
                if (idx < arr.length) arr.splice(idx, 1);
            } else if (op.op === 'remove') {
                if (typeof op.oldValue === 'string') {
                    arr.splice(Math.min(idx, arr.length), 0, op.oldValue);
                }
            } else if (typeof op.oldValue === 'string') {
                arr[idx] = op.oldValue;
            }
            if (arr.length === 0) delete prev[key];
            else prev[key] = arr;
        }
    }
    return prev;
}

/**
 * Compute an automatic kerning-group preflight plan for `font` using active
 * writing-script skills and Rust `counterpunch-core`.
 */
export async function planAutomaticKerningGroupsForFont(
    font: Font,
    options: {
        mode?: KerningGroupAutoMode;
        onlyGlyphs?: ReadonlySet<string> | null;
        cachedHints?: Record<string, RustSkillKerningGroupHint>;
    } = {}
): Promise<FontKerningGroupPreflight> {
    const skipGlyphs = ccmpShellNames(font.features);
    const skillHints =
        options.cachedHints ??
        (await skillManager
            .kerningGroups(
                collectSkillKerningGlyphInputs(font, options.onlyGlyphs)
            )
            .catch(() => ({})));
    const plan = font.planAutomaticKerningGroups(skillHints, {
        mode: options.mode ?? 'fill-missing',
        skipGlyphs,
        onlyGlyphs: options.onlyGlyphs ?? null
    });
    return { plan, skillHints, skipGlyphs };
}

function buildGlyphToGroupMap(
    groups: Record<string, string[]> | undefined
): Map<string, string> {
    const out = new Map<string, string>();
    if (!groups) return out;
    const sortedGroupNames = Object.keys(groups).sort((a, b) =>
        a.localeCompare(b)
    );
    for (const groupName of sortedGroupNames) {
        const members = groups[groupName];
        if (!Array.isArray(members)) continue;
        for (const member of members) {
            if (typeof member === 'string' && member && !out.has(member)) {
                out.set(member, groupName);
            }
        }
    }
    return out;
}

function resolveGlyphKerningGroupInspection(
    font: Font,
    glyphName: string,
    glyph: ReturnType<Font['findGlyph']>,
    glyphSide: 'left' | 'right',
    groupLookup: (name: string) => string | null,
    hints: Record<string, RustSkillKerningGroupHint>
): GlyphKerningGroupInspection {
    if (!glyph) {
        return {
            managed: true,
            status: 'auto',
            isManualOverride: false,
            expectedGroup: null,
            sourceLabel: null
        };
    }
    const currentGroup = groupLookup(glyphName);

    let expectedGroup: string | null = null;
    let autoLabel = 'Automatic from skill';

    const glyphHint = hints[glyph.name];
    if (glyphHint?.exclude) {
        expectedGroup = null;
        autoLabel = 'Excluded (tabular)';
    } else {
        const hasAutoComposite = (glyph.drawings || []).some(
            (d) => !d.is_background && d.isAutomaticAlignedDrawing()
        );
        let resolvedComposite = false;
        if (hasAutoComposite && font.docHandle > 0) {
            const terminal = runRustResolveAutomaticKerningTerminal(
                font.docHandle,
                glyphName,
                undefined,
                glyphSide
            );
            if (terminal && terminal !== glyphName) {
                resolvedComposite = true;
                expectedGroup = groupLookup(terminal);
                autoLabel = `Automatic from “${terminal}”`;
            }
        }
        if (!resolvedComposite) {
            expectedGroup = normalizeHintGroup(glyphHint?.[glyphSide]);
        }
    }

    if (currentGroup === expectedGroup) {
        return {
            managed: true,
            status: 'auto',
            isManualOverride: false,
            expectedGroup,
            sourceLabel: expectedGroup ? autoLabel : null
        };
    }
    return {
        managed: true,
        status: 'manual',
        isManualOverride: true,
        expectedGroup,
        sourceLabel: expectedGroup
            ? `Manual override (automatic: @${expectedGroup})`
            : 'Manual override'
    };
}

/**
 * Batch version of `inspectGlyphKerningGroupStatus` that computes feature
 * roles, skill hints, and group memberships once for all requested glyphs.
 */
export function inspectGlyphsKerningGroupStatus(
    font: Font | null | undefined,
    glyphNames: Iterable<string>,
    pairSide: 'first' | 'second'
): Map<string, GlyphKerningGroupInspection> {
    const results = new Map<string, GlyphKerningGroupInspection>();
    const uniqueNames = new Set<string>();
    for (const name of glyphNames) {
        if (name) uniqueNames.add(name);
    }
    if (uniqueNames.size === 0) return results;

    if (!font || !font.counterpunchManagesKerningGroups) {
        for (const name of uniqueNames) {
            results.set(name, {
                managed: false,
                status: 'manual',
                isManualOverride: false,
                expectedGroup: null,
                sourceLabel: null
            });
        }
        return results;
    }

    const glyphSide: 'left' | 'right' = pairSide === 'first' ? 'right' : 'left';
    const groupMap =
        pairSide === 'first' ? font.first_kern_groups : font.second_kern_groups;
    const glyphToGroup = buildGlyphToGroupMap(groupMap);
    const groupLookup = (name: string) => glyphToGroup.get(name) ?? null;

    const foundGlyphs = new Map<string, ReturnType<Font['findGlyph']>>();
    const presentNames = new Set<string>();
    for (const name of uniqueNames) {
        const glyph = font.findGlyph(name);
        foundGlyphs.set(name, glyph);
        if (glyph?.name) presentNames.add(glyph.name);
    }

    const hints =
        presentNames.size > 0
            ? skillManager.kerningGroupsSync(
                  collectSkillKerningGlyphInputs(font, presentNames)
              )
            : {};

    for (const name of uniqueNames) {
        results.set(
            name,
            resolveGlyphKerningGroupInspection(
                font,
                name,
                foundGlyphs.get(name),
                glyphSide,
                groupLookup,
                hints
            )
        );
    }
    return results;
}

/**
 * Inspect whether a glyph’s side currently matches Counterpunch’s automatic
 * kerning group or has been manually changed. Derived purely from font data
 * and active skills — no per-glyph metadata is stored.
 */
export function inspectGlyphKerningGroupStatus(
    font: Font | null | undefined,
    glyphName: string | null | undefined,
    pairSide: 'first' | 'second'
): GlyphKerningGroupInspection {
    if (!font || !glyphName || !font.counterpunchManagesKerningGroups) {
        return {
            managed: false,
            status: 'manual',
            isManualOverride: false,
            expectedGroup: null,
            sourceLabel: null
        };
    }
    const glyph = font.findGlyph(glyphName);
    if (!glyph) {
        return {
            managed: true,
            status: 'auto',
            isManualOverride: false,
            expectedGroup: null,
            sourceLabel: null
        };
    }
    const glyphSide: 'left' | 'right' = pairSide === 'first' ? 'right' : 'left';
    const groupMap =
        pairSide === 'first' ? font.first_kern_groups : font.second_kern_groups;
    const hints = skillManager.kerningGroupsSync(
        collectSkillKerningGlyphInputs(font, new Set([glyph.name]))
    );
    return resolveGlyphKerningGroupInspection(
        font,
        glyphName,
        glyph,
        glyphSide,
        (name) => findGroupForGlyphInMap(groupMap, name),
        hints
    );
}

/**
 * Recompute automatic kerning groups for `glyphNames` on `pairSide` immediately.
 * Only touches `pairSide` (never the opposite side) and reconciles kerning pairs
 * when running outside a bridged transaction.
 */
export function resetGlyphKerningGroupsToAuto(
    font: Font,
    pairSide: 'first' | 'second',
    glyphNames: readonly string[],
    skillHints: Record<string, RustSkillKerningGroupHint>
): boolean {
    if (!glyphNames.length) return false;
    const glyphSide: 'left' | 'right' = pairSide === 'first' ? 'right' : 'left';
    const targetSet = new Set(glyphNames);
    const prevFirst =
        pairSide === 'first'
            ? cloneJsonValue(font.first_kern_groups || {})
            : null;
    const prevSecond =
        pairSide === 'second'
            ? cloneJsonValue(font.second_kern_groups || {})
            : null;

    const currentMap =
        pairSide === 'first' ? font.first_kern_groups : font.second_kern_groups;
    if (currentMap) {
        const stripped: Record<string, string[]> = {};
        for (const [groupName, members] of Object.entries(currentMap)) {
            if (!Array.isArray(members)) continue;
            const remaining = members.filter((m) => !targetSet.has(m));
            if (remaining.length > 0) stripped[groupName] = remaining;
        }
        if (pairSide === 'first') font.first_kern_groups = stripped;
        else font.second_kern_groups = stripped;
    }

    const plan = font.applyAutomaticKerningGroups(skillHints, {
        mode: 'fill-missing',
        skipGlyphs: ccmpShellNames(font.features),
        onlyGlyphs: targetSet,
        onlySide: glyphSide
    });

    if (!window.patchSyncEngine) {
        font.propagateBaseKerningGroupChanges(
            glyphNames,
            prevFirst,
            prevSecond
        );
        font.reconcileKerningPairsForGroupChanges(prevFirst, prevSecond, true);
    }

    return plan.changes.length > 0 || currentMap !== undefined;
}

/**
 * Transaction finalizer hook:
 * 1. When `Counterpunch manages kerning groups` is ON: assigns automatic groups
 *    to newly added glyphs (or component/codepoint changes) and propagates base
 *    group edits to automatic composites whose group still matched the base’s
 *    pre-edit group.
 * 2. For all fonts: whenever kerning groups changed without an explicit station
 *    kerning rewrite in the same transaction, reconciles LTR/RTL kerning pairs
 *    so split-off/reset groups preserve kerning and emptied groups leave zero
 *    dead orphan pairs — all in the same undo step.
 */
export function buildDerivedKerningGroupOperations(
    operations: readonly TransactionBufferedOperation[],
    context: { label: string | null }
): TransactionBufferedOperation[] {
    if (context.label && SKIP_LABELS.test(context.label)) {
        return [];
    }
    const font = window.currentFontModel;
    if (!font) {
        return [];
    }
    const manages = font.counterpunchManagesKerningGroups;

    const addedOrUpdatedGlyphs = new Set<string>();
    const changedBaseGlyphs = new Set<string>();
    let alreadyMutatedStationKerning = false;

    for (const op of operations) {
        const head = op.path[0];
        if (head === 'glyphs' && manages) {
            if (op.op === 'add' && op.path.length === 2) {
                const name = (op.newValue as { name?: unknown } | null)?.name;
                if (typeof name === 'string' && name) {
                    addedOrUpdatedGlyphs.add(name);
                }
            } else if (op.path.length >= 3) {
                const seg = op.path[1];
                const field = op.path[2];
                if (
                    field === 'codepoints' ||
                    (field === 'layers' && isLayerComponentOrAlignmentOp(op))
                ) {
                    if (typeof seg === 'string' && seg) {
                        addedOrUpdatedGlyphs.add(seg);
                    } else if (typeof seg === 'number') {
                        const g = font.glyphs[seg];
                        if (g?.name) addedOrUpdatedGlyphs.add(g.name);
                    }
                }
            }
        } else if (
            head === 'first_kern_groups' ||
            head === 'second_kern_groups'
        ) {
            if (op.path.length === 1) {
                for (const name of collectChangedGroupMembers(
                    op.oldValue,
                    op.newValue
                )) {
                    changedBaseGlyphs.add(name);
                }
            } else if (op.path.length >= 2) {
                const addMembers = (val: unknown) => {
                    if (Array.isArray(val)) {
                        for (const m of val) {
                            if (typeof m === 'string' && m)
                                changedBaseGlyphs.add(m);
                        }
                    } else if (typeof val === 'string' && val) {
                        changedBaseGlyphs.add(val);
                    }
                };
                addMembers(op.oldValue);
                addMembers(op.newValue);
            }
        } else if (
            head === 'masters' &&
            op.path.length >= 3 &&
            (op.path[2] === 'kerning' || op.path[2] === 'kerning_rtl')
        ) {
            alreadyMutatedStationKerning = true;
        }
    }

    if (addedOrUpdatedGlyphs.size === 0 && changedBaseGlyphs.size === 0) {
        return [];
    }

    const derived: TransactionBufferedOperation[] = [];
    const oldFirst = cloneJsonValue(font.first_kern_groups || {});
    const oldSecond = cloneJsonValue(font.second_kern_groups || {});
    const preTxFirst = reconstructPreTransactionGroupsMap(
        oldFirst,
        operations,
        'first_kern_groups'
    );
    const preTxSecond = reconstructPreTransactionGroupsMap(
        oldSecond,
        operations,
        'second_kern_groups'
    );
    let nextFirst = oldFirst;
    let nextSecond = oldSecond;

    if (manages && addedOrUpdatedGlyphs.size > 0) {
        const hints = skillManager.kerningGroupsSync(
            collectSkillKerningGlyphInputs(font, addedOrUpdatedGlyphs)
        );
        const plan = font.planAutomaticKerningGroups(hints, {
            mode: 'fill-missing',
            skipGlyphs: ccmpShellNames(font.features),
            onlyGlyphs: addedOrUpdatedGlyphs
        });
        if (plan.changes.length > 0) {
            nextFirst = plan.nextFirstGroups;
            nextSecond = plan.nextSecondGroups;
        }
    }

    // Apply intermediate state quietly before base propagation if needed, then emit final diffs.
    if (
        !groupsMapEqual(oldFirst, nextFirst) ||
        !groupsMapEqual(oldSecond, nextSecond)
    ) {
        withSuppressedModelRecording(() => {
            if (!groupsMapEqual(oldFirst, nextFirst)) {
                font.first_kern_groups = nextFirst;
            }
            if (!groupsMapEqual(oldSecond, nextSecond)) {
                font.second_kern_groups = nextSecond;
            }
        });
    }

    if (manages && changedBaseGlyphs.size > 0 && font.docHandle > 0) {
        const patch = runRustComputePropagateBaseKerningGroups(
            font.docHandle,
            Array.from(changedBaseGlyphs),
            preTxFirst,
            preTxSecond
        );
        if (patch && patch.changes.length > 0) {
            if (patch.nextFirstGroups) nextFirst = patch.nextFirstGroups;
            if (patch.nextSecondGroups) nextSecond = patch.nextSecondGroups;
            withSuppressedModelRecording(() => {
                if (patch.nextFirstGroups) {
                    font.first_kern_groups = patch.nextFirstGroups;
                }
                if (patch.nextSecondGroups) {
                    font.second_kern_groups = patch.nextSecondGroups;
                }
            });
        }
    }

    if (!groupsMapEqual(oldFirst, nextFirst)) {
        derived.push({
            path: ['first_kern_groups'],
            op: 'set',
            oldValue: oldFirst,
            newValue: cloneJsonValue(nextFirst)
        });
    }
    if (!groupsMapEqual(oldSecond, nextSecond)) {
        derived.push({
            path: ['second_kern_groups'],
            op: 'set',
            oldValue: oldSecond,
            newValue: cloneJsonValue(nextSecond)
        });
    }

    // Reconcile station LTR/RTL kerning pairs after final group memberships settle
    // (including after base-to-composite propagation).
    if (
        !alreadyMutatedStationKerning &&
        (preTxFirst !== null || preTxSecond !== null) &&
        font.docHandle > 0
    ) {
        const migrateEmptiedIntoExisting = Boolean(
            context.label && /^Reset kerning group/.test(context.label)
        );
        const reconcile = runRustComputeReconcileKerningPairsForGroupChanges(
            font.docHandle,
            preTxFirst,
            preTxSecond,
            migrateEmptiedIntoExisting
        );
        if (reconcile && reconcile.stationPatches.length > 0) {
            const stations = font.stations || [];
            for (const sp of reconcile.stationPatches) {
                const stationIdx = stations.findIndex(
                    (s) => s.id === sp.stationId
                );
                if (stationIdx < 0) continue;
                const station = stations[stationIdx]!;
                if (sp.kerning !== undefined) {
                    const prevKerning = cloneJsonValue(station.kerning || {});
                    const nextKerning = cloneJsonValue(sp.kerning);
                    withSuppressedModelRecording(() => {
                        station.kerning = nextKerning;
                    });
                    derived.push({
                        path: ['masters', stationIdx, 'kerning'],
                        op: 'set',
                        oldValue: prevKerning,
                        newValue: cloneJsonValue(nextKerning)
                    });
                }
                if (sp.kerningRtl !== undefined) {
                    const prevKerningRtl = cloneJsonValue(
                        station.kerning_rtl || {}
                    );
                    const nextKerningRtl = cloneJsonValue(sp.kerningRtl);
                    withSuppressedModelRecording(() => {
                        station.kerning_rtl = nextKerningRtl;
                    });
                    derived.push({
                        path: ['masters', stationIdx, 'kerning_rtl'],
                        op: 'set',
                        oldValue: prevKerningRtl,
                        newValue: cloneJsonValue(nextKerningRtl)
                    });
                }
            }
        }
    }

    return derived;
}
