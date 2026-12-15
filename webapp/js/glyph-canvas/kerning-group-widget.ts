import { collectKerningGroupMemberships } from '../kerning-utils';
import { runBridgeTransaction } from '../bridge-transaction';
import { reportRefusedEdit } from './edit-refusal-notice';

export type KerningPairSide = 'first' | 'second';

export { collectKerningGroupMemberships };

export type KerningGroupsHost = {
    first_kern_groups?: Record<string, string[]>;
    second_kern_groups?: Record<string, string[]>;
    rebuildAutomaticCompositesForKerningGroupMembership?: (
        pairSide: KerningPairSide,
        glyphNames: Iterable<string>
    ) => Set<string>;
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
};

export type KerningGroupWidgetSide = {
    pairSide: KerningPairSide;
    title: string;
    glyphNames: string[];
    missingGlyphNames: string[];
    chips: KerningGroupChip[];
};

export type KerningGroupWidgetOptions = {
    startSide: KerningGroupWidgetSide;
    endSide: KerningGroupWidgetSide;
    center: HTMLElement;
    isRTL?: boolean;
    onSelectChip?: (chip: KerningGroupChip) => void;
    onRemoveChip?: (chip: KerningGroupChip) => void;
    onAdd?: (pairSide: KerningPairSide, glyphNames: string[]) => void;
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
    groupNames: string[]
): KerningGroupChip[] {
    return groupNames.map((groupName) => ({
        pairSide,
        kind: 'group' as const,
        name: groupName,
        key: `@${groupName}`,
        label: formatKerningOperandLabel('group', groupName),
        removable: true
    }));
}

export function buildEditViewKerningGroupSide(
    pairSide: KerningPairSide,
    glyphNames: string[],
    groups: Record<string, string[]> | undefined,
    isRTL: boolean = false
): KerningGroupWidgetSide {
    const summary = summarizeKerningGroupsForGlyphs(groups, glyphNames);
    return {
        pairSide,
        title: formatKerningGroupKindLabel(pairSide, isRTL),
        glyphNames,
        missingGlyphNames: summary.missingGlyphNames,
        chips: buildGroupKerningChips(pairSide, summary.groupNames)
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
    include: boolean
): boolean {
    const normalizedGroupName = groupName.trim().replace(/^@+/, '');
    if (!normalizedGroupName || glyphNames.length === 0) {
        return false;
    }

    let groups = getGroupsForPairSide(fontModel, pairSide);
    if (!groups) {
        if (!include) {
            return false;
        }
        groups = ensureGroupsForPairSide(fontModel, pairSide);
    }

    let changed = false;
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
                continue;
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
        }
        if (members.length === 0) {
            delete groups[normalizedGroupName];
        }
    }

    if (changed) {
        fontModel.rebuildAutomaticCompositesForKerningGroupMembership?.(
            pairSide,
            glyphNames
        );
    }

    return changed;
}

function el<K extends keyof HTMLElementTagNameMap>(
    tag: K,
    className: string,
    text?: string
): HTMLElementTagNameMap[K] {
    const node = document.createElement(tag);
    node.className = className;
    if (text !== undefined) {
        node.textContent = text;
    }
    return node;
}

function formatAddChipTitle(side: KerningGroupWidgetSide): string {
    const missingGlyphNames = side.missingGlyphNames;
    if (
        side.chips.some((chip) => chip.kind === 'group') &&
        missingGlyphNames.length > 0
    ) {
        return 'Only empty fields will be filled';
    }
    if (missingGlyphNames.length === 1) {
        return `Add kerning group to glyph "${missingGlyphNames[0]}"`;
    }
    return 'Add kerning group';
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
        button.title = chip.label;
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
            options.onSelectChip?.(chip);
        });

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
                options.onAdd?.(side.pairSide, missingGlyphNames)
            );
        }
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
    onRefused?: () => void
): boolean {
    const normalizedGroupName = groupName.trim().replace(/^@+/, '');
    if (!fontModel || !normalizedGroupName || glyphNames.length === 0)
        return false;
    try {
        return runBridgeTransaction(
            window.patchSyncEngine,
            include
                ? 'Add kern group membership'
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
                    include
                )
        );
    } catch (error) {
        reportRefusedEdit(error);
        onRefused?.();
        return false;
    }
}
