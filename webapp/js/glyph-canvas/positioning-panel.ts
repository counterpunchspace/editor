/**
 * The property panel for a selected contextual positioning rule, and the list
 * of the font’s rules in the left sidebar.
 */

import type { PositioningRule, PositioningSlotSpec } from '../rust-doc-store';
import { ArrowAdjustableTextInput } from '../arrow-adjustable-text-input';
import { createBackdropTippyMenu } from '../tippy-utils';
import { createEl as el } from '../ui/dom';
import type {
    ContextualPositioningController,
    CreationChoice
} from './contextual-positioning';
import { kerningGroupListSide } from '../kerning-utils';
import { isKerningRule, movingSlots, rolesInRule } from './positioning-hits';
import type { FoundExamples, PositioningExample } from './positioning-examples';

type AmountField = 'x' | 'y' | 'kern';
type Controller = ContextualPositioningController;

const AMOUNT_INDEX = { x: 0, y: 1, kern: 2 } as const;
const SVG = 'http://www.w3.org/2000/svg';
/** Largest picture in the “Add context” panel, in pixels. */
const CHOICE_WIDTH = 190;
const CHOICE_HEIGHT = 130;

function button(
    className: string,
    label: string,
    onClick: (anchor: HTMLButtonElement) => void
): HTMLButtonElement {
    const node = el('button', className, label);
    node.type = 'button';
    node.addEventListener('click', () => onClick(node));
    return node;
}

function fieldValue(
    controller: Controller,
    rule: PositioningRule,
    field: AmountField
): number | null {
    const amounts = controller.shownAmounts(rule, controller.selectedSlot);
    return amounts ? amounts[AMOUNT_INDEX[field]] : null;
}

/** Show the amounts of a running drag without rebuilding the panel. */
export function syncPositioningAmountFields(
    controller: Controller,
    panel: HTMLElement | null
): void {
    const rule = controller.selectedRule;
    if (!rule || !panel) return;
    for (const input of panel.querySelectorAll<HTMLInputElement>(
        'input[data-positioning-amount]'
    )) {
        const field = input.dataset.positioningAmount as AmountField;
        input.value = String(fieldValue(controller, rule, field) ?? '');
    }
}

function amountInput(
    controller: Controller,
    rule: PositioningRule,
    field: AmountField
): HTMLElement {
    const label = { x: 'X', y: 'Y', kern: 'Kern' }[field];
    const input = el('input', 'glyph-property-input');
    input.type = 'text';
    input.inputMode = 'numeric';
    input.dataset.positioningAmount = field;
    input.dataset.propertyField = `positioning-${field}`;
    input.setAttribute('aria-label', label);
    const value = fieldValue(controller, rule, field);
    input.value = value === null ? '' : String(value);
    input.disabled = controller.lockedReason !== null;
    const apply = (next: number) => controller.setAmount(field, next);
    new ArrowAdjustableTextInput({
        input,
        getValue: () => Number(input.value) || 0,
        applyValue: apply,
        findReplacementInput: () =>
            document.querySelector<HTMLInputElement>(
                `.positioning-panel input[data-positioning-amount="${field}"]`
            ),
        burstScope: false
    });
    input.addEventListener('change', () => {
        const next = Math.round(Number(input.value.replace('−', '-')));
        if (Number.isFinite(next)) apply(next);
        else input.value = String(fieldValue(controller, rule, field) ?? 0);
    });
    input.addEventListener('keydown', (event) => {
        if (event.key === 'Enter') input.blur();
    });
    return el('label', 'positioning-amount', el('span', '', label), input);
}

/** Pick what a slot stands for: a glyph, a class, or a kerning group. */
function openSlotMenu(
    controller: Controller,
    anchor: HTMLElement,
    glyphName: string,
    pairSide: 'first' | 'second',
    isRTL: boolean,
    onPick: (spec: PositioningSlotSpec) => void,
    moves: { value: boolean; onToggle: () => void } | null
): void {
    const font = controller.font;
    if (!font) return;
    const root = el('div', 'kerning-group-popover');
    const input = el('input', 'kerning-group-popover-input');
    input.type = 'text';
    input.spellcheck = false;
    input.placeholder = 'Glyph names, @classes or @groups';
    const pick = (spec: PositioningSlotSpec) => {
        menu.hide();
        onPick(spec);
    };
    const list = el('div', 'kerning-group-popover-list');
    const add = (name: string, meta: string, spec: PositioningSlotSpec) => {
        const item = button('kerning-group-popover-item', '', () => pick(spec));
        item.append(
            el('span', 'kerning-group-popover-item-name', name),
            el('span', 'kerning-group-popover-item-meta', meta)
        );
        list.appendChild(item);
    };
    if (glyphName) add(glyphName, 'glyph', { code: glyphName });
    // A class made from a kerning group is listed as that group.
    const madeFromGroups = controller.rules.kerningGroups;
    for (const [name, size] of font.featureClassesWith(glyphName))
        if (!madeFromGroups[name])
            add(`@${name}`, `class · ${size}`, { code: `@${name}` });
    const side = kerningGroupListSide(pairSide, isRTL);
    const groups =
        (side === 'first' ? font.first_kern_groups : font.second_kern_groups) ??
        {};
    for (const [name, members] of Object.entries(groups))
        if (members.includes(glyphName))
            add(`@${name}`, `kerning group · ${members.length}`, {
                kerningGroup: { side, name }
            });
    input.addEventListener('keydown', (event) => {
        if (event.key !== 'Enter' || !input.value.trim()) return;
        event.preventDefault();
        const code = input.value.trim();
        const typed = code.match(/^@(\S+)$/)?.[1] ?? '';
        const isGroup = !!groups[typed] && !font.features?.classes?.[typed];
        pick(isGroup ? { kerningGroup: { side, name: typed } } : { code });
    });
    root.append(list, input);
    if (moves) {
        const box = el('input');
        box.type = 'checkbox';
        box.checked = moves.value;
        box.addEventListener('change', () => {
            menu.hide();
            moves.onToggle();
        });
        root.appendChild(el('label', 'positioning-moves', box, 'Moves'));
    }
    const menu = createBackdropTippyMenu(anchor, {
        backdropClass: 'kerning-group-popover-backdrop',
        content: root,
        placement: 'top-start',
        offset: [0, 6],
        maxWidth: 320,
        zIndex: 10004,
        onHide: (instance) => {
            setTimeout(() => instance.destroy(), 0);
        }
    });
    menu.show();
}

function withMoves(
    specs: PositioningSlotSpec[],
    slot: number,
    moves: boolean
): PositioningSlotSpec[] {
    return specs.map((spec, i) => (i === slot ? { ...spec, moves } : spec));
}

/** Offers to name a mark that the selected rule ignores. */
export function openIgnoredMarkMenu(
    controller: Controller,
    index: number,
    getReferenceClientRect: () => DOMRect
): void {
    const name = controller.glyphName(index);
    const root = el(
        'div',
        'positioning-ignored',
        el('span', '', `The rule ignores ${name} here.`),
        button('positioning-button', 'Make it part of the rule', () => {
            menu.hide();
            void controller.nameIgnoredMark(index);
        }),
        el(
            'span',
            'positioning-note',
            'Adds a rule with its own amounts. It applies instead of this one where the mark is present.'
        )
    );
    const menu = createBackdropTippyMenu(document.body, {
        backdropClass: 'kerning-group-popover-backdrop',
        content: root,
        placement: 'top',
        offset: [0, 6],
        maxWidth: 260,
        zIndex: 10004,
        getReferenceClientRect,
        onHide: (instance) => {
            setTimeout(() => instance.destroy(), 0);
        }
    });
    menu.show();
}

function slotColumn(
    controller: Controller,
    rule: PositioningRule,
    title: 'Before' | 'Moves' | 'After',
    slots: number[],
    isRTL: boolean
): HTMLElement {
    const moving = movingSlots(rule);
    const locked = rule.readOnlyReason !== null;
    const column = el(
        'div',
        `positioning-column is-${title.toLowerCase()}`,
        el('div', 'glyph-property-control-label', title)
    );
    const chips = el('div', 'positioning-chips');
    const hit = controller.selectedHit;
    // A kerning amount is stored on the glyph before the one it moves.
    const valueSlotOf = (slot: number) =>
        isKerningRule(rule) ? slot - 1 : slot;
    const outer = title === 'Before' ? 0 : rule.slots.length - 1;
    for (const slot of slots) {
        const { glyphs, value: ownValue } = rule.slots[slot];
        const code = controller.shownCode(rule.slots[slot].code);
        const valueSlot = valueSlotOf(slot);
        const value = rule.slots[valueSlot]?.value ?? null;
        const here = hit ? controller.glyphName(hit.glyphs[slot]) : '';
        const chip = button('glyph-kerning-pill positioning-chip', code, () => {
            if (value && valueSlot !== controller.selectedSlot) {
                controller.selectSlot(valueSlot);
                return;
            }
            openSlotMenu(
                controller,
                chip,
                here || glyphs[0],
                slot <= moving[moving.length - 1] ? 'first' : 'second',
                isRTL,
                (spec) =>
                    controller.setSlots(
                        controller
                            .slotSpecs()
                            .map((old, i) =>
                                i === slot ? { ...old, ...spec } : old
                            )
                    ),
                // At least one glyph has to move.
                valueSlot < 0 || (value && moving.length === 1)
                    ? null
                    : {
                          value: value !== null,
                          onToggle: () =>
                              controller.setSlots(
                                  withMoves(
                                      controller.slotSpecs(),
                                      valueSlot,
                                      value === null
                                  )
                              )
                      }
            );
        });
        chip.disabled = locked;
        chip.title = glyphs.join(' ');
        chip.classList.toggle(
            'is-selected',
            value !== null &&
                moving.length > 1 &&
                valueSlot === controller.selectedSlot
        );
        const entry = el('div', 'positioning-slot', chip);
        if (here && here !== code)
            entry.appendChild(el('span', 'positioning-here', `here ${here}`));
        const contextSize = rule.slots.length - moving.length;
        if (
            !locked &&
            !value &&
            !ownValue &&
            slot === outer &&
            contextSize > 1
        ) {
            const remove = button('positioning-icon', '✕', () =>
                controller.setSlots(
                    controller.slotSpecs().filter((_, i) => i !== slot)
                )
            );
            remove.setAttribute('aria-label', `Remove ${code} from the rule`);
            entry.appendChild(remove);
        }
        chips.appendChild(entry);
        // The marks this rule ignores up to its next glyph.
        for (const index of hit ? controller.ignoredMarks : []) {
            if (controller.slotBefore(index) !== slot) continue;
            const name = controller.glyphName(index);
            const ignored = button(
                'glyph-kerning-pill positioning-chip is-ignored',
                name,
                () =>
                    openIgnoredMarkMenu(controller, index, () =>
                        ignored.getBoundingClientRect()
                    )
            );
            ignored.title = `The rule ignores ${name} here`;
            chips.appendChild(
                el(
                    'div',
                    'positioning-slot',
                    ignored,
                    el('span', 'positioning-here', 'ignored')
                )
            );
        }
    }
    if (title !== 'Moves' && !locked) {
        const side = title === 'Before' ? 'before' : 'after';
        const extend = button('positioning-icon', '+', () => {
            const insert = (spec: PositioningSlotSpec) => {
                const specs = controller.slotSpecs();
                controller.setSlots(
                    side === 'before' ? [spec, ...specs] : [...specs, spec]
                );
            };
            const name = controller.neighbour(side);
            if (name) insert({ code: name });
            else
                openSlotMenu(
                    controller,
                    extend,
                    '',
                    side === 'before' ? 'first' : 'second',
                    isRTL,
                    insert,
                    null
                );
        });
        extend.setAttribute('aria-label', `Add a glyph ${side} the rule`);
        extend.title = `Add a glyph ${side}`;
        // The new glyph goes on the outer end.
        const atStart = (side === 'before') !== isRTL;
        if (atStart) chips.prepend(extend);
        else chips.append(extend);
    }
    if (isRTL) {
        const entries = [...chips.children];
        const plus = entries.filter((node) =>
            node.classList.contains('positioning-icon')
        );
        const ordered = entries.filter((node) => !plus.includes(node));
        ordered.reverse();
        chips.replaceChildren(
            ...(title === 'Before'
                ? [...ordered, ...plus]
                : [...plus, ...ordered])
        );
    }
    if (title === 'Moves' && slots.length === 0)
        chips.appendChild(
            el('span', 'positioning-note', 'whatever comes next')
        );
    column.appendChild(chips);
    if (title === 'Moves') {
        const fields: AmountField[] = isKerningRule(rule)
            ? ['kern']
            : ['x', 'y'];
        column.appendChild(
            el(
                'div',
                'positioning-amounts',
                undefined,
                ...fields.map((field) => amountInput(controller, rule, field))
            )
        );
    }
    return column;
}

function placesBar(controller: Controller): HTMLElement | null {
    const { hits, current } = controller.places;
    if (hits.length < 2) return null;
    const previous = button('positioning-icon', '‹', () => controller.step(-1));
    previous.setAttribute('aria-label', 'Previous place');
    const next = button('positioning-icon', '›', () => controller.step(1));
    next.setAttribute('aria-label', 'Next place');
    return el(
        'div',
        'positioning-places',
        previous,
        `${current + 1} of ${hits.length} in this text`,
        next
    );
}

function sharedQuestion(
    controller: Controller,
    rule: PositioningRule
): HTMLElement {
    const count = rule.sharedWith.length + 1;
    const others =
        rule.sharedWith.length === 1 ? 'another rule' : 'other rules';
    return el(
        'div',
        'positioning-question',
        el('span', '', `This amount is shared with ${others}.`),
        button('positioning-button', `Change all ${count} rules`, () =>
            controller.answerScope('all')
        ),
        button('positioning-button', 'Only this rule', () =>
            controller.answerScope('one')
        ),
        button('positioning-button', 'Cancel', () =>
            controller.answerScope('cancel')
        )
    );
}

function notes(controller: Controller, rule: PositioningRule): string[] {
    const lines: string[] = [];
    const locked = controller.lockedReason;
    if (locked) lines.push(locked);
    if (rule.overriddenByAutomatic)
        lines.push(
            'Automatic mark positioning runs after this rule and replaces its moves.'
        );
    if (rule.exceptions.length > 0)
        lines.push(
            `Except in: ${rule.exceptions
                .map((slots) =>
                    controller.shownCode(
                        slots.map((slot) => slot.code).join(' ')
                    )
                )
                .join('; ')}`
        );
    const inLookup = controller.rulesInLookup(rule).length;
    if (rule.lookup && inLookup > 1)
        lines.push(
            `${rule.lookup} has ${inLookup} rules. The first one that matches applies, and they share the setting for other marks.`
        );
    if (rule.unignored?.isLimited)
        lines.push(
            `With this many letters, ${controller.shownCode(rule.unignored.code)} on the letters farthest away still blocks the rule.`
        );
    const hit = controller.selectedHit;
    if (hit) {
        const index = hit.glyphs[controller.selectedSlot];
        const others = controller.otherRulesAt(index);
        const own = controller.shownAmounts(rule, controller.selectedSlot);
        const total = controller.totalShift(index);
        if (others.length > 0)
            lines.push(
                `Also moved by ${others
                    .map((other) => controller.ruleLabel(other))
                    .join(', ')}`
            );
        const differs =
            own &&
            (isKerningRule(rule)
                ? total.ax !== own[2]
                : total.dx !== own[0] || total.dy !== own[1]);
        if (differs)
            lines.push(
                isKerningRule(rule)
                    ? `All rules together: ${total.ax}`
                    : `All rules together: X ${total.dx}, Y ${total.dy}`
            );
        if (isKerningRule(rule)) {
            const pair = controller.pairKerning(hit);
            if (pair) lines.push(`Added to pair kerning of ${pair}`);
        }
    } else lines.push('This rule does not apply in the text shown.');
    return lines;
}

function glyphPath(
    glyph: { path: string; x: number; y: number },
    className: string | null
): SVGPathElement {
    const path = document.createElementNS(SVG, 'path');
    path.setAttribute('d', glyph.path);
    path.setAttribute(
        'transform',
        `translate(${glyph.x} ${-glyph.y}) scale(1 -1)`
    );
    if (className) path.classList.add(className);
    return path;
}

function exampleImage(example: PositioningExample): SVGSVGElement {
    const svg = document.createElementNS(SVG, 'svg');
    const top = 1000;
    const height = 1500;
    svg.setAttribute('viewBox', `0 ${-top} ${example.width || 1} ${height}`);
    svg.style.width = `${(example.width * 40) / height}px`;
    for (const glyph of example.glyphs) {
        svg.appendChild(glyphPath(glyph, glyph.moved ? 'is-moved' : null));
    }
    return svg;
}

function exampleStrip(controller: Controller): HTMLElement {
    const strip = el('div', 'positioning-examples');
    const state = controller.examples.current;
    const found: FoundExamples | null =
        state.kind === 'ready'
            ? state.found
            : state.kind === 'loading'
              ? state.previous
              : null;
    strip.appendChild(el('span', 'glyph-property-control-label', 'Examples'));
    for (const example of found?.examples ?? []) {
        const item = button('positioning-example', '', () =>
            controller.openExample(example.text)
        );
        item.title = example.text;
        item.setAttribute('aria-label', `Show ${example.text} on the canvas`);
        item.appendChild(exampleImage(example));
        strip.appendChild(item);
    }
    const message =
        state.kind === 'loading' && !found
            ? 'Looking for examples…'
            : state.kind === 'failed'
              ? 'Examples need a font that compiles.'
              : found && found.examples.length === 0
                ? 'No text found that uses this rule.'
                : null;
    if (message) strip.appendChild(el('span', 'positioning-note', message));
    if (found && found.missing.length > 0) {
        const note = el(
            'span',
            'positioning-note',
            `No example for ${found.missing.length === 1 ? found.missing[0] : `${found.missing.length} glyphs`}`
        );
        note.title = found.missing.join(' ');
        strip.appendChild(note);
    }
    return strip;
}

export function renderPositioningPanel(
    controller: Controller,
    panel: HTMLElement
): void {
    const rule = controller.selectedRule;
    if (!rule) return;
    const hit = controller.selectedHit;
    const isRTL = hit ? hit.isRTL : /-ar\b|-hb\b/.test(rule.code);
    const roles = rolesInRule(rule);
    const last = roles.lastIndexOf('moves');
    const first = last < 0 ? roles.length : roles.indexOf('moves');
    const range = (from: number, to: number) =>
        Array.from({ length: Math.max(0, to - from) }, (_, i) => from + i);
    panel.classList.remove('hidden');
    panel.classList.add('positioning-panel');
    panel.classList.toggle('glyph-kerning-groups-rtl', isRTL);

    const columns = [
        slotColumn(controller, rule, 'Before', range(0, first), isRTL),
        slotColumn(controller, rule, 'Moves', range(first, last + 1), isRTL),
        slotColumn(
            controller,
            rule,
            'After',
            range(last < 0 ? roles.length : last + 1, roles.length),
            isRTL
        )
    ];
    if (isRTL) columns.reverse();

    const between = el('label', 'positioning-between');
    if (rule.between.kind === 'custom')
        between.append(
            `Ignores other marks in between, except ${controller.shownCode(rule.between.code)}`
        );
    else {
        const select = el('select', 'glyph-property-input');
        // A rule from the font can ignore only the marks it does not name.
        const { unignored } = rule;
        const isPartial = !!unignored && !unignored.isLimited;
        const options = [
            ['lookPast', 'Ignore'],
            ['stop', 'Block the rule']
        ];
        if (isPartial)
            options.unshift([
                'partial',
                `Ignore, except ${controller.shownCode(unignored.code)}`
            ]);
        const current = isPartial ? 'partial' : rule.between.kind;
        for (const [value, label] of options) {
            const option = el('option', '', label);
            option.value = value;
            option.selected = value === current;
            select.appendChild(option);
        }
        select.disabled = rule.readOnlyReason !== null;
        select.addEventListener(
            'change',
            () =>
                void controller.editRule({
                    op: 'setBetween',
                    ruleId: rule.id,
                    lookPastMarks: select.value === 'lookPast'
                })
        );
        between.append('Other marks in between', select);
    }

    const actions = el('div', 'positioning-actions');
    actions.append(
        el('span', 'positioning-name', controller.ruleLabel(rule)),
        el('span', 'positioning-note', rule.featureTag || 'prefix')
    );
    const places = placesBar(controller);
    if (places) actions.appendChild(places);
    actions.appendChild(between);
    if (hit && !rule.readOnlyReason)
        actions.appendChild(
            button('positioning-button', 'Use this word as example', () =>
                controller.useTextAsExample()
            )
        );
    actions.appendChild(
        button('positioning-button', 'Show code', () =>
            controller.showInFeatureCode()
        )
    );
    if (!rule.readOnlyReason)
        actions.appendChild(
            button(
                'positioning-button',
                'Delete rule',
                () =>
                    void controller.editRule({ op: 'delete', ruleId: rule.id })
            )
        );
    const close = button('positioning-icon', '✕', () => controller.deselect());
    close.setAttribute('aria-label', 'Close rule');
    actions.appendChild(close);

    panel.appendChild(actions);
    panel.appendChild(el('div', 'positioning-columns', undefined, ...columns));
    if (controller.isAsking)
        panel.appendChild(sharedQuestion(controller, rule));
    const lines = notes(controller, rule);
    if (lines.length > 0)
        panel.appendChild(
            el(
                'div',
                'positioning-notes',
                undefined,
                ...lines.map((line) => el('span', 'positioning-note', line))
            )
        );
    panel.appendChild(exampleStrip(controller));
}

/** What a new rule would do, with the glyph names in their colours. */
function choiceWords(choice: CreationChoice): {
    title: (string | HTMLElement)[];
    description: (string | HTMLElement)[];
} {
    const { roles } = choice;
    const { slots, kind } = choice.edit;
    const at = roles.indexOf('moves');
    const name = (slot: number) =>
        el(
            'span',
            `positioning-choice-name is-${roles[slot]}`,
            slots[slot].code
        );
    const has = (slot: number) => slots[slot] !== undefined;
    switch (kind) {
        case 'marks':
            return {
                title: ['Move ', name(at)],
                description: [
                    'On ',
                    name(at - 1),
                    ...(has(at - 2) ? [', after ', name(at - 2)] : []),
                    ...(has(at + 1) ? [', before ', name(at + 1)] : [])
                ]
            };
        case 'placement':
            return {
                title: ['Move only ', name(at)],
                description: [
                    ...(has(at - 1) && has(at + 1)
                        ? ['Between ', name(at - 1), ' and ', name(at + 1)]
                        : has(at - 1)
                          ? ['After ', name(at - 1)]
                          : ['Before ', name(at + 1)]),
                    '. Nothing else moves.'
                ]
            };
        case 'kerning':
            return {
                title: ['Kern ', name(at - 1), ' and ', name(at)],
                description: [
                    ...(has(at + 1)
                        ? ['Before ', name(at + 1)]
                        : ['After ', name(at - 2)]),
                    '. Moves ',
                    name(at),
                    ' and all that follows.'
                ]
            };
    }
}

/** One card per choice, all drawn at the same scale. */
function choiceCards(
    controller: Controller,
    choices: CreationChoice[],
    onPick: () => void
): HTMLElement {
    const pictures = choices.map((choice) => controller.choicePicture(choice));
    const boxes = pictures.map(({ box }) => box);
    const top = Math.max(...boxes.map((box) => box.maxY));
    const height = top - Math.min(...boxes.map((box) => box.minY));
    const width = Math.max(...boxes.map((box) => box.maxX - box.minX));
    const scale = Math.min(CHOICE_HEIGHT / height, CHOICE_WIDTH / width);
    const cards = el('div', 'positioning-choices');
    choices.forEach((choice, index) => {
        const { glyphs, box } = pictures[index];
        const svg = document.createElementNS(SVG, 'svg');
        const ownWidth = box.maxX - box.minX;
        svg.setAttribute(
            'viewBox',
            `${box.minX} ${-top} ${ownWidth} ${height}`
        );
        svg.setAttribute('width', String(ownWidth * scale));
        svg.setAttribute('height', String(height * scale));
        svg.setAttribute('aria-hidden', 'true');
        // Moved glyphs last, so that nothing covers them.
        const inFront = (role: string | null) => Number(role === 'moves');
        for (const glyph of [...glyphs].sort(
            (a, b) => inFront(a.role) - inFront(b.role)
        ))
            svg.appendChild(glyphPath(glyph, glyph.role && `is-${glyph.role}`));
        const { title, description } = choiceWords(choice);
        const { existing } = choice;
        const rule = controller.rules.rules.find(
            ({ id }) => id === existing?.hit.ruleId
        );
        const open = () => {
            onPick();
            if (existing) controller.openAt(existing.hit);
        };
        const create = () => {
            onPick();
            void controller.create(choice);
        };
        // A rule that covers more than these glyphs leaves two things to do.
        const asks = !!rule && !existing?.isIdentical;
        const card = asks
            ? el('div', 'positioning-choice is-asking')
            : button('positioning-choice', '', rule ? open : create);
        card.classList.toggle('is-rtl', choice.isRTL);
        const heading = el('span', 'positioning-choice-title');
        heading.append(...title);
        const words = el('span', 'positioning-choice-description');
        words.append(...description);
        card.append(svg, heading, words);
        if (rule) {
            const label = controller.ruleLabel(rule);
            const note = asks
                ? `${label} already covers this.`
                : `Opens the existing rule ${label}`;
            card.appendChild(el('span', 'positioning-note', note));
        }
        if (asks) {
            const isReadOnly = rule.readOnlyReason !== null;
            const add = button(
                'positioning-button',
                'New rule for these glyphs',
                create
            );
            add.disabled = isReadOnly;
            add.title =
                rule.readOnlyReason ??
                'Replaces the existing rule where both match, and starts with its amounts';
            card.append(button('positioning-button', 'Open rule', open), add);
        }
        cards.appendChild(card);
    });
    return cards;
}

/** Redraws the open “New rule” dialog; `null` while it is closed. */
let refreshOpenCreationMenu: (() => void) | null = null;

/** Keeps the open “New rule” dialog in step with the caret and the text. */
export function refreshCreationMenu(): void {
    refreshOpenCreationMenu?.();
}

function openCreationMenu(controller: Controller, anchor: HTMLElement): void {
    const body = el('div');
    const root = el(
        'div',
        'positioning-creation',
        el('div', 'glyph-property-control-label', 'New rule'),
        body
    );
    const fill = () => {
        const choices = controller.creationChoices();
        body.replaceChildren(
            choices.length > 0
                ? choiceCards(controller, choices, () => menu.hide())
                : el(
                      'span',
                      'positioning-note',
                      'No rule can start here. Move the cursor to another letter.'
                  )
        );
    };
    // The panel is rebuilt when the caret moves, and its button with it.
    let place = anchor.getBoundingClientRect();
    const refresh = () => {
        fill();
        void menu.popperInstance?.update();
    };
    const menu = createBackdropTippyMenu(anchor, {
        backdropClass: 'kerning-group-popover-backdrop',
        content: root,
        placement: 'top',
        offset: [0, 6],
        maxWidth: 'min(940px, 90vw)',
        zIndex: 10004,
        getReferenceClientRect: () => {
            const button = document.querySelector('.positioning-add');
            if (button) place = button.getBoundingClientRect();
            return place;
        },
        onHide: (instance) => {
            if (refreshOpenCreationMenu === refresh)
                refreshOpenCreationMenu = null;
            setTimeout(() => instance.destroy(), 0);
        }
    });
    fill();
    refreshOpenCreationMenu = refresh;
    menu.show();
}

/** “Add context” for the text at the caret; `null` when nothing can be added. */
export function createAddContextButton(
    controller: Controller
): HTMLElement | null {
    if (controller.creationChoices().length === 0) return null;
    const trigger = button(
        'positioning-button positioning-add',
        'Add context',
        (anchor) => openCreationMenu(controller, anchor)
    );
    trigger.title = 'Move or kern a glyph only between certain neighbours';
    return trigger;
}

export function renderPositioningSidebar(
    controller: Controller,
    container: HTMLElement
): void {
    const { rules } = controller.rules;
    container.className = 'editor-drawings-widget positioning-sidebar';
    container.replaceChildren();
    if (rules.length === 0) return;
    container.appendChild(
        el(
            'div',
            'editor-section-title',
            el('span', 'editor-section-title-text', 'Positioning rules')
        )
    );
    const counts = new Map<string, number>();
    for (const hit of controller.hits)
        counts.set(hit.ruleId, (counts.get(hit.ruleId) ?? 0) + 1);
    const selected = controller.selectedRule?.id;
    for (const rule of rules) {
        const count = counts.get(rule.id) ?? 0;
        // Apart from the name, so that a long name does not cut it off.
        const [name, place] = controller.ruleLabel(rule).split(' · ');
        const row = button('positioning-row', '', () =>
            controller.open(rule.id)
        );
        row.title = controller.shownCode(rule.code);
        row.setAttribute('aria-pressed', String(rule.id === selected));
        row.append(
            el('span', 'positioning-row-name', name),
            ...(place
                ? [el('span', 'positioning-row-place', `· ${place}`)]
                : []),
            el(
                'span',
                'positioning-note',
                count > 0 ? `${count} here` : 'example'
            )
        );
        container.appendChild(row);
    }
}
