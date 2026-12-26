/**
 * Inline Tippy popover for inspecting, assigning, changing, renaming, and
 * resetting kerning groups directly from the property panel chips.
 */

import type { Instance as TippyInstance } from 'tippy.js';
import type { Font } from '../babelfont-model';
import { createBackdropTippyMenu } from '../tippy-utils';
import { createEl as el } from '../ui/dom';
import { skillManager } from '../skills/skill-manager';
import { inspectGlyphKerningGroupStatus } from '../skills/managed-kerning-groups';
import {
    commitKerningGroupMembershipEdit,
    commitKerningGroupRename,
    commitKerningGroupResetToAuto,
    type KerningPairSide
} from './kerning-group-widget';

export interface KerningGroupPopoverOptions {
    anchor: HTMLElement;
    fontModel: Font;
    pairSide: KerningPairSide;
    sideLabel: string;
    glyphNames: string[];
    currentGroupName?: string | null;
    replaceExisting?: boolean;
    onChanged?: () => void;
}

let activePopover: TippyInstance | null = null;

export function closeActiveKerningGroupPopover(): void {
    if (activePopover) {
        const instance = activePopover;
        activePopover = null;
        instance.destroy();
    }
}

function getGroupEntries(
    fontModel: Font,
    pairSide: KerningPairSide
): Array<{ name: string; members: string[] }> {
    const map =
        pairSide === 'first'
            ? fontModel.first_kern_groups
            : fontModel.second_kern_groups;
    if (!map) return [];
    return Object.entries(map)
        .filter(([, members]) => Array.isArray(members) && members.length > 0)
        .map(([name, members]) => ({ name, members: [...members] }))
        .sort((a, b) => a.name.localeCompare(b.name));
}

export function openKerningGroupPopover(
    options: KerningGroupPopoverOptions
): TippyInstance {
    closeActiveKerningGroupPopover();

    const {
        anchor,
        fontModel,
        pairSide,
        sideLabel,
        glyphNames,
        currentGroupName = null,
        replaceExisting = Boolean(currentGroupName),
        onChanged
    } = options;

    const managed = fontModel.counterpunchManagesKerningGroups;
    const hasManualOverride =
        managed &&
        glyphNames.some(
            (g) =>
                inspectGlyphKerningGroupStatus(fontModel, g, pairSide)
                    .isManualOverride
        );
    const singleInspection =
        glyphNames.length === 1
            ? inspectGlyphKerningGroupStatus(fontModel, glyphNames[0], pairSide)
            : null;

    const root = el('div', 'kerning-group-popover');

    // Header: side + status badge
    const header = el('div', 'kerning-group-popover-header');
    const titleSpan = el(
        'span',
        'kerning-group-popover-title',
        currentGroupName ? `${sideLabel} · @${currentGroupName}` : sideLabel
    );
    header.appendChild(titleSpan);
    if (managed) {
        const statusText = hasManualOverride
            ? 'Manual'
            : (singleInspection?.sourceLabel ?? 'Automatic');
        const badge = el(
            'span',
            `kerning-group-popover-badge ${hasManualOverride ? 'is-manual' : 'is-auto'}`,
            statusText
        );
        header.appendChild(badge);
    }
    root.appendChild(header);

    // Current group members preview (when inspecting an existing chip)
    const entries = getGroupEntries(fontModel, pairSide);
    const currentEntry = currentGroupName
        ? entries.find((e) => e.name === currentGroupName)
        : undefined;
    if (currentEntry) {
        const membersBox = el('div', 'kerning-group-popover-members');
        const preview = currentEntry.members.slice(0, 18).join(', ');
        const extra =
            currentEntry.members.length > 18
                ? `, +${currentEntry.members.length - 18}`
                : '';
        membersBox.textContent = `Members (${currentEntry.members.length}): ${preview}${extra}`;
        root.appendChild(membersBox);
    }

    // Filter / create input
    const inputWrap = el('div', 'kerning-group-popover-input-wrap');
    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'kerning-group-popover-input';
    input.placeholder = currentGroupName
        ? 'Switch or create group…'
        : 'Assign or create group…';
    input.spellcheck = false;
    input.autocomplete = 'off';
    inputWrap.appendChild(input);
    root.appendChild(inputWrap);

    // Filtered list of existing groups + "Create @..."
    const listEl = el('div', 'kerning-group-popover-list');
    root.appendChild(listEl);

    const assignGroup = (targetName: string) => {
        const cleaned = targetName.trim().replace(/^@+/, '');
        if (!cleaned) return;
        closeActiveKerningGroupPopover();
        const changed = commitKerningGroupMembershipEdit(
            fontModel,
            pairSide,
            glyphNames,
            cleaned,
            true,
            () => onChanged?.(),
            { replaceExisting }
        );
        if (changed) onChanged?.();
    };

    const renderList = () => {
        const query = input.value.trim().replace(/^@+/, '');
        const lower = query.toLowerCase();
        listEl.innerHTML = '';

        const filtered = entries.filter((entry) => {
            if (!lower) return true;
            return (
                entry.name.toLowerCase().includes(lower) ||
                entry.members.some((m) => m.toLowerCase().includes(lower))
            );
        });

        const exactExists = entries.some((entry) => entry.name === query);
        if (query && !exactExists) {
            const createBtn = el(
                'button',
                'kerning-group-popover-item kerning-group-popover-create'
            ) as HTMLButtonElement;
            createBtn.type = 'button';
            createBtn.appendChild(
                el(
                    'span',
                    'kerning-group-popover-item-name',
                    `Create @${query}`
                )
            );
            createBtn.addEventListener('click', () => assignGroup(query));
            listEl.appendChild(createBtn);
        }

        for (const entry of filtered.slice(0, 60)) {
            const btn = el(
                'button',
                'kerning-group-popover-item'
            ) as HTMLButtonElement;
            btn.type = 'button';
            if (entry.name === currentGroupName) {
                btn.classList.add('is-current');
            }
            btn.appendChild(
                el('span', 'kerning-group-popover-item-name', `@${entry.name}`)
            );
            const meta = el(
                'span',
                'kerning-group-popover-item-meta',
                `${entry.members.length}`
            );
            btn.title = entry.members.slice(0, 12).join(', ');
            btn.appendChild(meta);
            btn.addEventListener('click', () => assignGroup(entry.name));
            listEl.appendChild(btn);
        }

        if (listEl.childElementCount === 0) {
            listEl.appendChild(
                el(
                    'div',
                    'kerning-group-popover-empty',
                    'Type a group name and press Enter'
                )
            );
        }
    };

    input.addEventListener('input', renderList);
    input.addEventListener('keydown', (event) => {
        if (event.key === 'Enter') {
            event.preventDefault();
            const raw = input.value.trim().replace(/^@+/, '');
            if (raw) {
                assignGroup(raw);
            } else {
                const firstBtn = listEl.querySelector(
                    'button.kerning-group-popover-item'
                ) as HTMLButtonElement | null;
                firstBtn?.click();
            }
        }
    });
    renderList();

    // Footer actions: Select members, Rename group, Remove, Reset to auto
    const actions = el('div', 'kerning-group-popover-actions');
    let hasActions = false;

    if (currentEntry) {
        hasActions = true;
        const selectBtn = el(
            'button',
            'kerning-group-popover-action',
            'Select members in Overview'
        ) as HTMLButtonElement;
        selectBtn.type = 'button';
        selectBtn.addEventListener('click', () => {
            closeActiveKerningGroupPopover();
            window.glyphOverviewInstance?.selectGlyphsByNames?.(
                currentEntry.members
            );
            window.focusView?.('view-overview');
        });
        actions.appendChild(selectBtn);

        const renameBtn = el(
            'button',
            'kerning-group-popover-action',
            `Rename @${currentEntry.name}…`
        ) as HTMLButtonElement;
        renameBtn.type = 'button';
        renameBtn.addEventListener('click', () => {
            const renameRow = el('div', 'kerning-group-popover-rename-row');
            const renameInput = document.createElement('input');
            renameInput.type = 'text';
            renameInput.className = 'kerning-group-popover-input';
            renameInput.value = currentEntry.name;
            renameInput.spellcheck = false;
            const confirmBtn = el(
                'button',
                'kerning-group-popover-rename-confirm',
                'Rename'
            ) as HTMLButtonElement;
            confirmBtn.type = 'button';
            const submitRename = () => {
                const nextName = renameInput.value.trim().replace(/^@+/, '');
                if (!nextName || nextName === currentEntry.name) {
                    closeActiveKerningGroupPopover();
                    return;
                }
                closeActiveKerningGroupPopover();
                const res = commitKerningGroupRename(
                    fontModel,
                    pairSide,
                    currentEntry.name,
                    nextName,
                    () => onChanged?.()
                );
                if (res.changed) onChanged?.();
            };
            confirmBtn.addEventListener('click', submitRename);
            renameInput.addEventListener('keydown', (e) => {
                if (e.key === 'Enter') {
                    e.preventDefault();
                    submitRename();
                }
            });
            renameRow.append(renameInput, confirmBtn);
            renameBtn.replaceWith(renameRow);
            renameInput.focus();
            renameInput.select();
        });
        actions.appendChild(renameBtn);

        const removeBtn = el(
            'button',
            'kerning-group-popover-action is-danger',
            glyphNames.length === 1
                ? `Remove from @${currentEntry.name}`
                : `Remove selected from @${currentEntry.name}`
        ) as HTMLButtonElement;
        removeBtn.type = 'button';
        removeBtn.addEventListener('click', () => {
            closeActiveKerningGroupPopover();
            const changed = commitKerningGroupMembershipEdit(
                fontModel,
                pairSide,
                glyphNames,
                currentEntry.name,
                false,
                () => onChanged?.()
            );
            if (changed) onChanged?.();
        });
        actions.appendChild(removeBtn);
    }

    if (managed && hasManualOverride) {
        hasActions = true;
        const resetBtn = el(
            'button',
            'kerning-group-popover-action is-auto',
            'Reset to automatic'
        ) as HTMLButtonElement;
        resetBtn.type = 'button';
        resetBtn.addEventListener('click', () => {
            closeActiveKerningGroupPopover();
            const glyphInputs = glyphNames
                .map((name) => fontModel.findGlyph(name))
                .filter((g): g is NonNullable<typeof g> => Boolean(g))
                .map((g) => ({
                    name: g.name,
                    codepoints: g.codepoints,
                    category:
                        typeof g.category === 'string' ? g.category : undefined
                }));
            const applyReset = (
                hints: Record<string, { left?: string; right?: string }>
            ) => {
                const changed = commitKerningGroupResetToAuto(
                    fontModel,
                    pairSide,
                    glyphNames,
                    hints,
                    () => onChanged?.()
                );
                if (changed) onChanged?.();
            };
            const syncHints = skillManager.kerningGroupsSync(glyphInputs);
            if (Object.keys(syncHints).length > 0 || !window.pyodide) {
                applyReset(syncHints);
            } else {
                void skillManager
                    .kerningGroups(glyphInputs)
                    .then(applyReset)
                    .catch(() => applyReset({}));
            }
        });
        actions.appendChild(resetBtn);
    }

    if (hasActions) {
        root.appendChild(actions);
    }

    const instance = createBackdropTippyMenu(anchor, {
        backdropClass: 'kerning-group-popover-backdrop',
        content: root,
        placement: 'top-start',
        offset: [0, 6],
        maxWidth: 320,
        zIndex: 10004,
        onShown: () => {
            requestAnimationFrame(() => input.focus());
        },
        onHide: () => {
            if (activePopover === instance) {
                activePopover = null;
            }
            setTimeout(() => instance.destroy(), 0);
        }
    });

    activePopover = instance;
    instance.show();
    return instance;
}
