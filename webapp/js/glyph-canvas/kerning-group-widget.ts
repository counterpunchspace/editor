import { collectKerningGroupMemberships } from '../kerning-utils';
import { createEl as el } from '../ui/dom';
import { runBridgeTransaction } from '../bridge-transaction';
import { reportRefusedEdit } from './edit-refusal-notice';
import {
    inspectGlyphKerningGroupStatus,
    inspectGlyphsKerningGroupStatus,
    resetGlyphKerningGroupsToAuto,
    type GlyphKerningGroupInspection
} from '../skills/managed-kerning-groups';
import type { Font } from '../babelfont-model';
import type { RustSkillKerningGroupHint } from '../rust-doc-store';

export type KerningPairSide = 'first' | 'second';

export { collectKerningGroupMemberships };

export type KerningGroupsHost = {
    first_kern_groups?: Record<string, string[]>;
    second_kern_groups?: Record<string, string[]>;
    counterpunchManagesKerningGroups?: boolean;
    rebuildAutomaticCompositesForKerningGroupMembership?: (
        pairSide: KerningPairSide,
        glyphNames: Iterable<string>
    ) => Set<string>;
    propagateBaseKerningGroupChanges?: (
        changedBaseGlyphs: Iterable<string>,
        previousFirstGroups?: Record<string, string[]> | null,
        previousSecondGroups?: Record<string, string[]> | null
    ) => boolean;
    reconcileKerningPairsForGroupChanges?: (
        previousFirstGroups?: Record<string, string[]> | null,
        previousSecondGroups?: Record<string, string[]> | null,
        migrateEmptiedIntoExisting?: boolean
    ) => { migratedPairCount: number; removedOrphanCount: number };
    renameKerningGroup?: (
        pairSide: KerningPairSide,
        oldName: string,
        newName: string
    ) => { changed: boolean; updatedPairCount: number };
};

export type KerningGroupChip = {
    pairSide: KerningPairSide;
    kind: 'glyph' | 'group';
    name: string;
    key: string;
    label: string;
    removable: boolean;
    participates?: boolean;
    compatible?: boolean;
    active?: boolean;
    autoStatus?: 'auto' | 'manual' | 'mixed';
    sourceLabel?: string | null;
    members?: string[];
};

export type KerningGroupWidgetSide = {
    pairSide: KerningPairSide;
    title: string;
    glyphNames: string[];
    missingGlyphNames: string[];
    chips: KerningGroupChip[];
    hasManualOverride?: boolean;
};

export type KerningGroupWidgetOptions = {
    startSide: KerningGroupWidgetSide;
    endSide: KerningGroupWidgetSide;
    center: HTMLElement;
    isRTL?: boolean;
    onSelectChip?: (chip: KerningGroupChip, anchorEl: HTMLElement) => void;
    onInspectChip?: (chip: KerningGroupChip, anchorEl: HTMLElement) => void;
    onRemoveChip?: (chip: KerningGroupChip) => void;
    onAdd?: (
        pairSide: KerningPairSide,
        glyphNames: string[],
        anchorEl: HTMLElement
    ) => void;
};

export function summarizeKerningGroupsForGlyphs(
    groups: Record<string, string[]> | undefined,
    glyphNames: string[]
): {
    groupNames: string[];
    missingGlyphNames: string[];
} {
    const uniqueGroups = new Set<string>();
    const missingGlyphNames: string[] = [];
    for (const glyphName of glyphNames) {
        const memberships = collectKerningGroupMemberships(groups, glyphName);
        if (memberships.length === 0) {
            missingGlyphNames.push(glyphName);
            continue;
        }
        for (const groupName of memberships) {
            uniqueGroups.add(groupName);
        }
    }

    return {
        groupNames: Array.from(uniqueGroups).sort((left, right) =>
            left.localeCompare(right)
        ),
        missingGlyphNames
    };
}

export function formatKerningOperandLabel(
    kind: 'glyph' | 'group',
    name: string
): string {
    return kind === 'group' ? `@${name}` : name;
}

export function formatKerningGroupKindLabel(
    pairSide: KerningPairSide,
    isRTL: boolean = false
): 'LKG' | 'RKG' {
    return (pairSide === 'first') === !isRTL ? 'RKG' : 'LKG';
}

export function formatKerningGroupKindTooltip(
    pairSide: KerningPairSide,
    isRTL: boolean = false
): string {
    return formatKerningGroupKindLabel(pairSide, isRTL) === 'LKG'
        ? 'Left kerning group'
        : 'Right kerning group';
}

export function formatTextModeKerningSideTitle(
    pairSide: KerningPairSide,
    isRTL: boolean = false
): string {
    const role = pairSide === 'first' ? 'First' : 'Second';
    return `${role} (${formatKerningGroupKindLabel(pairSide, isRTL)})`;
}

export function buildGroupKerningChips(
    pairSide: KerningPairSide,
    groupNames: string[],
    options?: {
        groups?: Record<string, string[]>;
        fontModel?: Font | null;
        glyphNames?: string[];
        inspections?: ReadonlyMap<string, GlyphKerningGroupInspection> | null;
    }
): KerningGroupChip[] {
    const fontModel = options?.fontModel;
    const managed = Boolean(fontModel?.counterpunchManagesKerningGroups);
    const glyphNames = options?.glyphNames ?? [];
    const groups = options?.groups;
    const inspections =
        options?.inspections ??
        (managed && fontModel && glyphNames.length > 0
            ? inspectGlyphsKerningGroupStatus(fontModel, glyphNames, pairSide)
            : null);

    return groupNames.map((groupName) => {
        const members = Array.isArray(groups?.[groupName])
            ? [...groups![groupName]!]
            : undefined;
        let autoStatus: 'auto' | 'manual' | 'mixed' | undefined;
        let sourceLabel: string | null | undefined;
        if (managed && fontModel && glyphNames.length > 0) {
            const groupGlyphs = members
                ? glyphNames.filter((g) => members.includes(g))
                : glyphNames;
            const inspected = (
                groupGlyphs.length > 0 ? groupGlyphs : glyphNames
            ).map(
                (g) =>
                    inspections?.get(g) ??
                    inspectGlyphKerningGroupStatus(fontModel, g, pairSide)
            );
            const allAuto = inspected.every((s) => s.status === 'auto');
            const allManual = inspected.every((s) => s.status === 'manual');
            autoStatus = allAuto ? 'auto' : allManual ? 'manual' : 'mixed';
            sourceLabel =
                inspected.length === 1
                    ? inspected[0]!.sourceLabel
                    : allAuto
                      ? 'Automatic'
                      : allManual
                        ? 'Manual override'
                        : 'Mixed automatic and manual';
        }
        return {
            pairSide,
            kind: 'group' as const,
            name: groupName,
            key: `@${groupName}`,
            label: formatKerningOperandLabel('group', groupName),
            removable: true,
            ...(autoStatus !== undefined ? { autoStatus } : {}),
            ...(sourceLabel !== undefined ? { sourceLabel } : {}),
            ...(members !== undefined ? { members } : {})
        };
    });
}

export function buildEditViewKerningGroupSide(
    pairSide: KerningPairSide,
    glyphNames: string[],
    groups: Record<string, string[]> | undefined,
    isRTL: boolean = false,
    fontModel?: Font | null
): KerningGroupWidgetSide {
    const summary = summarizeKerningGroupsForGlyphs(groups, glyphNames);
    const managed = Boolean(fontModel?.counterpunchManagesKerningGroups);
    const inspections =
        managed && fontModel && glyphNames.length > 0
            ? inspectGlyphsKerningGroupStatus(fontModel, glyphNames, pairSide)
            : null;
    const hasManualOverride =
        managed &&
        Boolean(
            inspections &&
            glyphNames.some((g) => inspections.get(g)?.isManualOverride)
        );
    return {
        pairSide,
        title: formatKerningGroupKindLabel(pairSide, isRTL),
        glyphNames,
        missingGlyphNames: summary.missingGlyphNames,
        chips: buildGroupKerningChips(pairSide, summary.groupNames, {
            groups,
            fontModel,
            glyphNames,
            inspections
        }),
        hasManualOverride
    };
}

function getGroupsForPairSide(
    fontModel: KerningGroupsHost,
    pairSide: KerningPairSide
): Record<string, string[]> | undefined {
    return pairSide === 'first'
        ? fontModel.first_kern_groups
        : fontModel.second_kern_groups;
}

function ensureGroupsForPairSide(
    fontModel: KerningGroupsHost,
    pairSide: KerningPairSide
): Record<string, string[]> {
    let groups = getGroupsForPairSide(fontModel, pairSide);
    if (groups) {
        return groups;
    }

    groups = {};
    if (pairSide === 'first') {
        fontModel.first_kern_groups = groups;
    } else {
        fontModel.second_kern_groups = groups;
    }
    return getGroupsForPairSide(fontModel, pairSide) ?? groups;
}

export function applyKerningGroupMembership(
    fontModel: KerningGroupsHost,
    pairSide: KerningPairSide,
    glyphNames: string[],
    groupName: string,
    include: boolean,
    options?: { replaceExisting?: boolean }
): boolean {
    const normalizedGroupName = groupName.trim().replace(/^@+/, '');
    if (!normalizedGroupName || glyphNames.length === 0) {
        return false;
    }

    const replaceExisting = options?.replaceExisting === true;

    const existingGroups = getGroupsForPairSide(fontModel, pairSide);
    const previousGroupsSnapshot: Record<string, string[]> = {};
    if (existingGroups) {
        for (const [k, v] of Object.entries(existingGroups)) {
            if (Array.isArray(v)) previousGroupsSnapshot[k] = [...v];
        }
    }

    let groups = existingGroups;
    if (!groups) {
        if (!include) {
            return false;
        }
        groups = ensureGroupsForPairSide(fontModel, pairSide);
    }

    let changed = false;
    const touchedGlyphs: string[] = [];
    for (const glyphName of glyphNames) {
        const existingGroupNames = collectKerningGroupMemberships(
            groups,
            glyphName
        );
        if (include) {
            if (
                existingGroupNames.length > 0 &&
                !existingGroupNames.includes(normalizedGroupName)
            ) {
                if (!replaceExisting) {
                    continue;
                }
                for (const prevGroup of existingGroupNames) {
                    const prevMembers = groups[prevGroup];
                    if (!Array.isArray(prevMembers)) continue;
                    const idx = prevMembers.indexOf(glyphName);
                    if (idx >= 0) {
                        prevMembers.splice(idx, 1);
                        changed = true;
                    }
                    if (prevMembers.length === 0) {
                        delete groups[prevGroup];
                    }
                }
            }
            if (!Array.isArray(groups[normalizedGroupName])) {
                groups[normalizedGroupName] = [];
            }
            if (!groups[normalizedGroupName].includes(glyphName)) {
                groups[normalizedGroupName].push(glyphName);
                groups[normalizedGroupName].sort((left, right) =>
                    left.localeCompare(right)
                );
                changed = true;
            }
            touchedGlyphs.push(glyphName);
            continue;
        }

        const members = groups[normalizedGroupName];
        if (!Array.isArray(members)) {
            continue;
        }
        const memberIndex = members.indexOf(glyphName);
        if (memberIndex >= 0) {
            members.splice(memberIndex, 1);
            changed = true;
            touchedGlyphs.push(glyphName);
        }
        if (members.length === 0) {
            delete groups[normalizedGroupName];
        }
    }

    if (changed) {
        fontModel.rebuildAutomaticCompositesForKerningGroupMembership?.(
            pairSide,
            touchedGlyphs.length > 0 ? touchedGlyphs : glyphNames
        );
        if (!window.patchSyncEngine) {
            const prevFirst =
                pairSide === 'first' ? previousGroupsSnapshot : null;
            const prevSecond =
                pairSide === 'second' ? previousGroupsSnapshot : null;
            fontModel.propagateBaseKerningGroupChanges?.(
                touchedGlyphs.length > 0 ? touchedGlyphs : glyphNames,
                prevFirst,
                prevSecond
            );
            fontModel.reconcileKerningPairsForGroupChanges?.(
                prevFirst,
                prevSecond,
                false
            );
        }
    }

    return changed;
}

function formatAddChipTitle(side: KerningGroupWidgetSide): string {
    const missingGlyphNames = side.missingGlyphNames;
    if (
        side.chips.some((chip) => chip.kind === 'group') &&
        missingGlyphNames.length > 0
    ) {
        return 'Only empty fields will be filled';
    }
    if (side.hasManualOverride && missingGlyphNames.length > 0) {
        return 'Manual (no group) — click to assign or restore automatic';
    }
    if (missingGlyphNames.length === 1) {
        return `Add kerning group to glyph “${missingGlyphNames[0]}”`;
    }
    return 'Add kerning group';
}

function formatChipTooltip(chip: KerningGroupChip): string {
    if (chip.kind !== 'group') {
        return chip.label;
    }
    const lines: string[] = [];
    if (chip.sourceLabel) {
        lines.push(`${chip.label} · ${chip.sourceLabel}`);
    } else {
        lines.push(chip.label);
    }
    if (chip.members && chip.members.length > 0) {
        const shown = chip.members.slice(0, 12).join(', ');
        const suffix =
            chip.members.length > 12 ? `, +${chip.members.length - 12}` : '';
        lines.push(`Members (${chip.members.length}): ${shown}${suffix}`);
    }
    return lines.join('\n');
}

function formatRemoveChipTitle(
    side: KerningGroupWidgetSide,
    chip: KerningGroupChip
): string {
    if (side.glyphNames.length === 1) {
        return `Remove kerning group "${chip.name}" from glyph "${side.glyphNames[0]}"`;
    }
    if (side.glyphNames.length > 1) {
        return `Remove kerning group "${chip.name}" from selected glyphs`;
    }
    return `Remove kerning group "${chip.name}"`;
}

function createSide(
    side: KerningGroupWidgetSide,
    options: KerningGroupWidgetOptions
): HTMLElement {
    const sideElement = el('div', 'glyph-kerning-side');

    const header = el('span', 'glyph-property-control-label', side.title);
    header.dataset.kerningSide = side.pairSide;
    header.title = formatKerningGroupKindTooltip(side.pairSide, options.isRTL);

    const pills = el('div', 'glyph-kerning-pills');

    for (const chip of side.chips) {
        const button = el(
            'button',
            'glyph-filter-legend-item glyph-kerning-pill'
        );
        button.type = 'button';
        button.dataset.kerningSide = chip.pairSide;
        button.dataset.kerningKey = chip.key;
        if (chip.autoStatus) {
            button.dataset.autoStatus = chip.autoStatus;
        }
        button.title = formatChipTooltip(chip);
        if (chip.kind === 'group' && chip.autoStatus === 'auto') {
            const autoIcon = el(
                'span',
                'material-symbols-outlined glyph-kerning-pill-auto-icon',
                'sync'
            );
            autoIcon.setAttribute('aria-hidden', 'true');
            button.appendChild(autoIcon);
        }
        button.appendChild(
            el(
                'span',
                'glyph-filter-legend-label glyph-kerning-pill-label',
                chip.label
            )
        );
        button.classList.toggle(
            'glyph-kerning-pill-base',
            chip.kind === 'glyph'
        );
        button.classList.toggle(
            'glyph-kerning-pill-auto',
            chip.kind === 'group' && chip.autoStatus === 'auto'
        );
        button.classList.toggle(
            'glyph-kerning-pill-manual-override',
            chip.kind === 'group' && chip.autoStatus === 'manual'
        );
        button.classList.toggle(
            'glyph-kerning-pill-participates',
            !!chip.participates
        );
        button.classList.toggle('selected-glyph-group', !!chip.compatible);
        button.classList.toggle('active', !!chip.active);

        if (chip.removable) {
            const removeBadge = el('span', 'glyph-kerning-pill-remove');
            removeBadge.title = formatRemoveChipTitle(side, chip);
            removeBadge.setAttribute('aria-hidden', 'true');
            const removeIcon = el(
                'span',
                'material-symbols-outlined glyph-kerning-pill-remove-icon',
                'close'
            );
            removeIcon.setAttribute('aria-hidden', 'true');
            removeBadge.appendChild(removeIcon);
            button.appendChild(removeBadge);
        }

        button.addEventListener('click', (event) => {
            if (
                (event.target as HTMLElement | null)?.closest(
                    '.glyph-kerning-pill-remove'
                )
            ) {
                event.preventDefault();
                options.onRemoveChip?.(chip);
                return;
            }
            options.onSelectChip?.(chip, button);
        });

        if (chip.kind === 'group' && options.onInspectChip) {
            button.addEventListener('contextmenu', (event) => {
                event.preventDefault();
                event.stopPropagation();
                options.onInspectChip?.(chip, button);
            });
        }

        pills.appendChild(button);
    }

    const missingGlyphNames = side.missingGlyphNames;
    const showAddChip =
        missingGlyphNames.length > 0 ||
        (side.glyphNames.length === 0 &&
            !side.chips.some((chip) => chip.kind === 'group'));
    if (showAddChip) {
        const canAdd = missingGlyphNames.length > 0;
        const placeholder = el(
            canAdd ? 'button' : 'span',
            'glyph-kerning-pill glyph-kerning-pill-placeholder',
            '+'
        );
        if (canAdd) {
            (placeholder as HTMLButtonElement).type = 'button';
            placeholder.addEventListener('click', () =>
                options.onAdd?.(side.pairSide, missingGlyphNames, placeholder)
            );
        }
        placeholder.classList.toggle(
            'glyph-kerning-pill-manual-override',
            !!side.hasManualOverride
        );
        placeholder.dataset.kerningSide = side.pairSide;
        placeholder.title = formatAddChipTitle(side);
        pills.appendChild(placeholder);
    }

    sideElement.append(header, pills);
    sideElement.classList.toggle(
        'glyph-kerning-side-multiline',
        side.chips.length + (showAddChip ? 1 : 0) > 2
    );
    return sideElement;
}

export function renderKerningGroupWidget(
    parent: HTMLElement,
    options: KerningGroupWidgetOptions
): HTMLElement {
    const content = el(
        'div',
        'glyph-property-panel-content glyph-kerning-panel-content'
    );
    const shell = el('div', 'glyph-kerning-panel-shell');
    const center = el('div', 'glyph-kerning-center');
    center.appendChild(options.center);
    shell.append(
        createSide(options.startSide, options),
        center,
        createSide(options.endSide, options)
    );
    content.appendChild(shell);
    parent.appendChild(content);
    return content;
}

export function commitKerningGroupMembershipEdit(
    fontModel: KerningGroupsHost | null | undefined,
    pairSide: KerningPairSide,
    glyphNames: string[],
    groupName: string,
    include: boolean,
    onRefused?: () => void,
    options?: { replaceExisting?: boolean }
): boolean {
    const normalizedGroupName = groupName.trim().replace(/^@+/, '');
    if (!fontModel || !normalizedGroupName || glyphNames.length === 0)
        return false;
    try {
        return runBridgeTransaction(
            window.patchSyncEngine,
            include
                ? options?.replaceExisting
                    ? 'Change kern group membership'
                    : 'Add kern group membership'
                : 'Remove kern group membership',
            null,
            {
                compileChangeSource: 'keyboard-kerning-groups',
                compileEditType: 'kerning-groups'
            },
            () =>
                applyKerningGroupMembership(
                    fontModel,
                    pairSide,
                    glyphNames,
                    normalizedGroupName,
                    include,
                    {
                        replaceExisting: options?.replaceExisting ?? false
                    }
                )
        );
    } catch (error) {
        reportRefusedEdit(error);
        onRefused?.();
        return false;
    }
}

export function commitKerningGroupRename(
    fontModel: KerningGroupsHost | null | undefined,
    pairSide: KerningPairSide,
    oldName: string,
    newName: string,
    onRefused?: () => void
): { changed: boolean; updatedPairCount: number } {
    const normalizedOld = oldName.trim().replace(/^@+/, '');
    const normalizedNew = newName.trim().replace(/^@+/, '');
    if (
        !fontModel?.renameKerningGroup ||
        !normalizedOld ||
        !normalizedNew ||
        normalizedOld === normalizedNew
    ) {
        return { changed: false, updatedPairCount: 0 };
    }
    try {
        return runBridgeTransaction(
            window.patchSyncEngine,
            `Rename kerning group @${normalizedOld} to @${normalizedNew}`,
            null,
            {
                compileChangeSource: 'keyboard-kerning-groups',
                compileEditType: 'kerning-groups'
            },
            () =>
                fontModel.renameKerningGroup!(
                    pairSide,
                    normalizedOld,
                    normalizedNew
                )
        );
    } catch (error) {
        reportRefusedEdit(error);
        onRefused?.();
        return { changed: false, updatedPairCount: 0 };
    }
}

export function commitKerningGroupResetToAuto(
    fontModel: Font | null | undefined,
    pairSide: KerningPairSide,
    glyphNames: readonly string[],
    skillHints: Record<string, RustSkillKerningGroupHint>,
    onRefused?: () => void
): boolean {
    if (!fontModel || glyphNames.length === 0) return false;
    try {
        return runBridgeTransaction(
            window.patchSyncEngine,
            'Reset kerning group to automatic',
            null,
            {
                compileChangeSource: 'keyboard-kerning-groups',
                compileEditType: 'kerning-groups'
            },
            () =>
                resetGlyphKerningGroupsToAuto(
                    fontModel,
                    pairSide,
                    glyphNames,
                    skillHints
                )
        );
    } catch (error) {
        reportRefusedEdit(error);
        onRefused?.();
        return false;
    }
}
