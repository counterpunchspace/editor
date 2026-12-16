import { ArrowAdjustableTextInput } from '../arrow-adjustable-text-input';
import {
    DEFAULT_LINE_HEIGHT_PERCENT,
    isTextAlign,
    type TextAlign
} from './text-run-layout';
import {
    formatPointSize,
    getScreenUnitScale,
    parsePointSize,
    pointSizeToViewportScale,
    viewportScaleToPointSize
} from './point-size';
import { showScreenCalibrationDialog } from './screen-calibration-dialog';
import { editorTabsMenuControl } from './editor-tabs-menu';

const ALIGN_BAR_WIDTHS = [14, 10, 14, 8];
const ALIGN_BAR_XS: Record<TextAlign, number[]> = {
    left: [3, 3, 3, 3],
    center: [3, 5, 3, 6],
    right: [3, 7, 3, 9]
};

function alignmentIconSvg(align: TextAlign): string {
    const rects = ALIGN_BAR_XS[align]
        .map(
            (x, i) =>
                `<rect x="${x}" y="${3 + i * 3.5}" width="${ALIGN_BAR_WIDTHS[i]}" height="2" rx="0.5" fill="currentColor"/>`
        )
        .join('');
    return `<svg viewBox="0 0 20 20" width="16" height="16" aria-hidden="true">${rects}</svg>`;
}

function iconLabelHtml(icon: string): string {
    return `<span class="material-symbols-outlined" aria-hidden="true">${icon}</span>`;
}

const TEXT_LAYOUT_FIELD_IDS = new Set([
    'glyph-line-height-input',
    'glyph-point-size-input'
]);

function isTitleBarTextField(element: EventTarget | null): boolean {
    return (
        element instanceof HTMLElement &&
        (TEXT_LAYOUT_FIELD_IDS.has(element.id) ||
            element.closest('.view-title-field') !== null)
    );
}

function restoreCanvasAfterTextLayoutField(
    arrowInput: ArrowAdjustableTextInput | null,
    relatedTarget: EventTarget | null
): void {
    if (arrowInput?.isApplyingStep) {
        return;
    }
    if (isTitleBarTextField(relatedTarget)) {
        return;
    }
    setTimeout(() => {
        if (arrowInput?.isApplyingStep) {
            return;
        }
        if (isTitleBarTextField(document.activeElement)) {
            return;
        }
        window.glyphCanvas?.canvas?.focus({ preventScroll: true });
    }, 0);
}

export function createPointSizeActionButton(config: {
    id?: string;
    icon: string;
    label: string;
    onClick: () => void;
}): HTMLButtonElement {
    const button = document.createElement('button');
    button.type = 'button';
    if (config.id) {
        button.id = config.id;
    }
    button.className = 'text-layout-calibrate-btn';
    button.setAttribute('aria-label', config.label);
    button.title = config.label;
    button.innerHTML = iconLabelHtml(config.icon);
    button.addEventListener('click', (event) => {
        event.stopPropagation();
        config.onClick();
    });
    return button;
}

export function createNumericLayoutField(config: {
    id: string;
    label: string;
    icon: string;
    value: string;
    suffix: string;
    inputClassName?: string;
    commit: (input: HTMLInputElement) => void;
    getValue: () => number;
    applyValue: (value: number, input: HTMLInputElement) => void;
    extra?: HTMLElement | HTMLElement[];
}): {
    field: HTMLDivElement;
    input: HTMLInputElement;
    arrowInput: ArrowAdjustableTextInput;
} {
    const field = document.createElement('div');
    field.className = 'view-title-field text-layout-field';
    const inputClass = config.inputClassName
        ? `text-layout-input ${config.inputClassName}`
        : 'text-layout-input';
    field.innerHTML =
        `<label class="text-layout-icon-label" for="${config.id}" title="${config.label}" aria-label="${config.label}">${iconLabelHtml(config.icon)}</label>` +
        `<input id="${config.id}" type="text" inputmode="decimal" class="${inputClass}" aria-label="${config.label}" title="${config.label}">` +
        `<span class="text-layout-suffix">${config.suffix}</span>`;
    const input = field.querySelector('input') as HTMLInputElement;
    input.value = config.value;
    const arrowInput = new ArrowAdjustableTextInput({
        input,
        getValue: config.getValue,
        applyValue: (value) => config.applyValue(value, input),
        findReplacementInput: () => document.querySelector(`#${config.id}`)
    });
    const commit = () => config.commit(input);
    input.addEventListener('change', commit);
    input.addEventListener('keydown', (event) => {
        if (event.key !== 'Enter') return;
        event.preventDefault();
        event.stopPropagation();
        commit();
        input.blur();
    });
    input.addEventListener('blur', (event) => {
        commit();
        restoreCanvasAfterTextLayoutField(arrowInput, event.relatedTarget);
    });
    if (config.extra) {
        const extras = Array.isArray(config.extra)
            ? config.extra
            : [config.extra];
        for (const extraEl of extras) {
            field.appendChild(extraEl);
        }
    }
    return { field, input, arrowInput };
}

export class TextLayoutControls {
    section: HTMLElement | null = null;
    private lineHeightInput: HTMLInputElement | null = null;
    private pointSizeInput: HTMLInputElement | null = null;
    private addPreviewSplitButton: HTMLButtonElement | null = null;
    private arrowInput: ArrowAdjustableTextInput | null = null;
    private pointSizeArrowInput: ArrowAdjustableTextInput | null = null;
    private listenersBound = false;

    constructor() {
        this.bindGlobalListeners();
    }

    private bindGlobalListeners(): void {
        if (this.listenersBound) {
            return;
        }
        this.listenersBound = true;
        window.addEventListener('glyphCanvasViewportChanged', () => {
            this.syncPointSizeField();
        });
        window.addEventListener('screenUnitScaleChanged', () => {
            this.syncPointSizeField();
        });
    }

    currentPointSize(): number | null {
        const scale = window.glyphCanvas?.viewportManager?.scale;
        if (!Number.isFinite(scale) || scale === undefined) {
            return null;
        }
        return viewportScaleToPointSize(
            scale,
            window.currentFontModel?.upm,
            getScreenUnitScale()
        );
    }

    syncPointSizeField(): void {
        const input = this.pointSizeInput;
        if (!input || document.activeElement === input) {
            return;
        }
        const pointSize = this.currentPointSize();
        if (pointSize === null) {
            return;
        }
        const next = formatPointSize(pointSize);
        if (input.value !== next) {
            input.value = next;
        }
    }

    syncPreviewSplitButton(): void {
        const button = this.addPreviewSplitButton;
        if (!button) {
            return;
        }
        const panelCount = window.glyphCanvas?.previewSplit?.panelCount() ?? 1;
        button.hidden = panelCount >= 2;
    }

    applyPointSize(pointSize: number): void {
        const scale = pointSizeToViewportScale(
            pointSize,
            window.currentFontModel?.upm,
            getScreenUnitScale()
        );
        window.glyphCanvas?.setScaleTowardFocus(scale);
        this.syncPointSizeField();
    }

    createSection(): HTMLElement {
        const host = document.getElementById('editor-text-layout');
        if (host && !host.querySelector('#editor-tabs-dropdown-btn')) {
            host.appendChild(editorTabsMenuControl.createTriggerButton());
        }
        const section = document.createElement('div');
        section.id = 'glyph-text-layout-section';
        this.section = section;
        host?.appendChild(section);
        this.render();
        return section;
    }

    render() {
        if (!this.section) {
            return;
        }

        const textRun = window.glyphCanvas?.textRunEditor;
        const lineHeight =
            textRun?.lineHeightPercent ?? DEFAULT_LINE_HEIGHT_PERCENT;
        const align = textRun?.textAlign ?? 'left';
        const pointSize = this.currentPointSize();

        const temp = document.createElement('div');
        const lineHeightSpec = createNumericLayoutField({
            id: 'glyph-line-height-input',
            label: 'Line height',
            icon: 'format_line_spacing',
            value: String(lineHeight),
            suffix: '%',
            getValue: () =>
                window.glyphCanvas?.textRunEditor?.lineHeightPercent ??
                DEFAULT_LINE_HEIGHT_PERCENT,
            commit: (input) => {
                const parsed = Number.parseFloat(input.value);
                window.glyphCanvas?.textRunEditor?.setLineHeightPercent(
                    Number.isFinite(parsed)
                        ? parsed
                        : DEFAULT_LINE_HEIGHT_PERCENT
                );
                input.value = String(
                    window.glyphCanvas?.textRunEditor?.lineHeightPercent ??
                        DEFAULT_LINE_HEIGHT_PERCENT
                );
            },
            applyValue: (value, input) => {
                window.glyphCanvas?.textRunEditor?.setLineHeightPercent(value);
                input.value = String(
                    window.glyphCanvas?.textRunEditor?.lineHeightPercent ??
                        DEFAULT_LINE_HEIGHT_PERCENT
                );
            }
        });
        this.arrowInput = lineHeightSpec.arrowInput;

        const calibrateButton = createPointSizeActionButton({
            icon: 'straighten',
            label: 'Calibrate screen',
            onClick: () => showScreenCalibrationDialog()
        });
        const addPreviewButton = createPointSizeActionButton({
            id: 'glyph-preview-split-add-btn',
            icon: 'add',
            label: 'Add preview panel',
            onClick: () => {
                window.glyphCanvas?.previewSplit?.addPanel();
            }
        });
        addPreviewButton.hidden =
            (window.glyphCanvas?.previewSplit?.panelCount() ?? 1) >= 2;

        const pointSizeSpec = createNumericLayoutField({
            id: 'glyph-point-size-input',
            label: 'Point size',
            icon: 'format_size',
            value: pointSize === null ? '' : formatPointSize(pointSize),
            suffix: 'pt',
            inputClassName: 'text-layout-point-size-input',
            extra: [calibrateButton, addPreviewButton],
            getValue: () => this.currentPointSize() ?? 12,
            commit: (input) => {
                const parsed = parsePointSize(input.value);
                if (parsed === null) {
                    this.syncPointSizeField();
                    return;
                }
                this.applyPointSize(parsed);
                const next = this.currentPointSize();
                input.value = formatPointSize(next ?? parsed);
            },
            applyValue: (value) => {
                if (!Number.isFinite(value) || value <= 0) return;
                this.applyPointSize(value);
                const liveInput = document.querySelector(
                    '#glyph-point-size-input'
                ) as HTMLInputElement | null;
                if (liveInput) {
                    liveInput.value = formatPointSize(
                        this.currentPointSize() ?? value
                    );
                }
            }
        });
        this.pointSizeArrowInput = pointSizeSpec.arrowInput;
        temp.append(lineHeightSpec.field, pointSizeSpec.field);

        const alignRow = document.createElement('div');
        alignRow.className = 'text-layout-align';
        alignRow.setAttribute('role', 'group');
        alignRow.setAttribute('aria-label', 'Text alignment');

        const options: Array<{ id: TextAlign; label: string }> = [
            { id: 'left', label: 'Left' },
            { id: 'center', label: 'Center' },
            { id: 'right', label: 'Right' }
        ];
        for (const option of options) {
            const button = document.createElement('button');
            button.type = 'button';
            button.className = 'view-title-button text-layout-align-button';
            button.setAttribute('aria-label', option.label);
            button.setAttribute(
                'aria-pressed',
                option.id === align ? 'true' : 'false'
            );
            if (option.id === align) {
                button.classList.add('active');
            }
            button.innerHTML = alignmentIconSvg(option.id);
            button.addEventListener('click', () => {
                if (!isTextAlign(option.id)) {
                    return;
                }
                window.glyphCanvas?.textRunEditor?.setTextAlign(option.id);
                this.section
                    ?.querySelectorAll('.text-layout-align-button')
                    .forEach((el) => {
                        const isActive =
                            el.getAttribute('aria-label') === option.label;
                        el.classList.toggle('active', isActive);
                        el.setAttribute(
                            'aria-pressed',
                            isActive ? 'true' : 'false'
                        );
                    });
            });
            alignRow.appendChild(button);
        }
        temp.appendChild(alignRow);

        requestAnimationFrame(() => {
            if (!this.section) {
                return;
            }
            this.section.replaceChildren(...Array.from(temp.childNodes));
            this.lineHeightInput = this.section.querySelector(
                '#glyph-line-height-input'
            );
            this.pointSizeInput = this.section.querySelector(
                '#glyph-point-size-input'
            );
            this.addPreviewSplitButton = this.section.querySelector(
                '#glyph-preview-split-add-btn'
            );
            this.syncPreviewSplitButton();
        });
    }
}

export const textLayoutControls = new TextLayoutControls();
