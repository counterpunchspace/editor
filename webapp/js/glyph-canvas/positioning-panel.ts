/**
 * The property panel for a selected contextual positioning rule, and the list
 * of the font’s rules in the left sidebar.
 */

import type { PositioningRule, PositioningSlotSpec } from '../rust-doc-store';
import { ArrowAdjustableTextInput } from '../arrow-adjustable-text-input';
import { createBackdropTippyMenu } from '../tippy-utils';
import { createEl as el } from '../ui/dom';
import type { ContextualPositioningController } from './contextual-positioning';
import { kerningGroupListSide } from '../kerning-utils';
import { isKerningRule, movingSlots } from './positioning-hits';
import type { FoundExamples, PositioningExample } from './positioning-examples';

type AmountField = 'x' | 'y' | 'kern';
type Controller = ContextualPositioningController;

const AMOUNT_INDEX = { x: 0, y: 1, kern: 2 } as const;
const SVG = 'http://www.w3.org/2000/svg';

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
    input.placeholder = 'Glyph names or @classes';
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
    for (const [name, size] of font.featureClassesWith(glyphName))
        add(`@${name}`, String(size), { code: `@${name}` });
    const side = kerningGroupListSide(pairSide, isRTL);
    const groups =
        (side === 'first' ? font.first_kern_groups : font.second_kern_groups) ??
        {};
    for (const [name, members] of Object.entries(groups))
        if (members.includes(glyphName))
            add(`Kerning group ${name}`, String(members.length), {
                kerningGroup: { side, name }
            });
    input.addEventListener('keydown', (event) => {
        if (event.key !== 'Enter' || !input.value.trim()) return;
        event.preventDefault();
        pick({ code: input.value.trim() });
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
    const outer = title === 'Before' ? 0 : rule.slots.length - 1;
    for (const slot of slots) {
        const { code, glyphs, value } = rule.slots[slot];
        const here = hit ? controller.glyphName(hit.glyphs[slot]) : '';
        const chip = button('glyph-kerning-pill positioning-chip', code, () => {
            if (value && slot !== controller.selectedSlot) {
                controller.selectSlot(slot);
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
                value && moving.length === 1
                    ? null
                    : {
                          value: value !== null,
                          onToggle: () =>
                              controller.setSlots(
                                  withMoves(
                                      controller.slotSpecs(),
                                      slot,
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
                slot === controller.selectedSlot
        );
        const entry = el('div', 'positioning-slot', chip);
        if (here && here !== code)
            entry.appendChild(el('span', 'positioning-here', `here ${here}`));
        const contextSize = rule.slots.length - moving.length;
        if (!locked && !value && slot === outer && contextSize > 1) {
            const remove = button('positioning-icon', '✕', () =>
                controller.setSlots(
                    controller.slotSpecs().filter((_, i) => i !== slot)
                )
            );
            remove.setAttribute('aria-label', `Remove ${code} from the rule`);
            entry.appendChild(remove);
        }
        chips.appendChild(entry);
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
                .map((slots) => slots.map((slot) => slot.code).join(' '))
                .join('; ')}`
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

function exampleImage(example: PositioningExample): SVGSVGElement {
    const svg = document.createElementNS(SVG, 'svg');
    const top = 1000;
    const height = 1500;
    svg.setAttribute('viewBox', `0 ${-top} ${example.width || 1} ${height}`);
    svg.style.width = `${(example.width * 40) / height}px`;
    for (const glyph of example.glyphs) {
        const path = document.createElementNS(SVG, 'path');
        path.setAttribute('d', glyph.path);
        path.setAttribute(
            'transform',
            `translate(${glyph.x} ${-glyph.y}) scale(1 -1)`
        );
        if (glyph.moved) path.classList.add('is-moved');
        svg.appendChild(path);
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
    const moving = movingSlots(rule);
    const first = moving[0] ?? rule.slots.length;
    const last = moving[moving.length - 1] ?? -1;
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
            range(last + 1, rule.slots.length),
            isRTL
        )
    ];
    if (isRTL) columns.reverse();

    const between = el('label', 'positioning-between');
    if (rule.between.kind === 'custom')
        between.append(`Counts only the marks in ${rule.between.code}`);
    else {
        const select = el('select', 'glyph-property-input');
        for (const [value, label] of [
            ['lookPast', 'Look past it'],
            ['stop', 'Don’t move']
        ]) {
            const option = el('option', '', label);
            option.value = value;
            option.selected = value === rule.between.kind;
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
        between.append('If another mark sits in between', select);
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

/** “Add context” for the text at the caret; `null` when nothing can be added. */
export function createAddContextButton(
    controller: Controller
): HTMLElement | null {
    const choices = controller.creationChoices();
    if (choices.length === 0) return null;
    const trigger = button(
        'positioning-button positioning-add',
        'Add context',
        (anchor) => {
            const root = el('div', 'kerning-group-popover');
            const list = el('div', 'kerning-group-popover-list');
            for (const choice of choices)
                list.appendChild(
                    button('kerning-group-popover-item', choice.label, () => {
                        menu.hide();
                        void controller.create(choice);
                    })
                );
            root.appendChild(list);
            const menu = createBackdropTippyMenu(anchor, {
                backdropClass: 'kerning-group-popover-backdrop',
                content: root,
                placement: 'top',
                offset: [0, 6],
                maxWidth: 320,
                zIndex: 10004,
                onHide: (instance) => {
                    setTimeout(() => instance.destroy(), 0);
                }
            });
            menu.show();
        }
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
        const row = button('positioning-row', '', () =>
            controller.open(rule.id)
        );
        row.title = rule.code;
        row.setAttribute('aria-pressed', String(rule.id === selected));
        row.append(
            el('span', 'positioning-row-name', controller.ruleLabel(rule)),
            el(
                'span',
                'positioning-note',
                count > 0 ? `${count} here` : 'example'
            )
        );
        container.appendChild(row);
    }
}
