import { get_font_axes } from '../opentype-table-reader';
import { parseFeatureVariationGlyphName } from '../babelfont-model';
import { Logger } from '../logger';
import {
    clampToAxisRange,
    designspaceToUserspace,
    reconcileUserspaceLocation,
    userspaceAxisRanges,
    userspaceToDesignspace,
    type UserspaceAxisRange,
    type UserspaceCoordinate,
    type UserspaceLocation
} from '../locations';

const console = new Logger('Variations');

export const AXIS_SLIDER_DRAWING_SNAP_PX = 2;
export const AXIS_SLIDER_THUMB_SIZE_PX = 12;
const AXIS_SLIDER_DRAWING_VALUE_EPSILON = 0.01;

interface VariationAxis {
    tag: string;
    name: string;
    min: UserspaceCoordinate;
    max: UserspaceCoordinate;
    default: UserspaceCoordinate;
}

/**
 * Persistent state for a play-loop animation on one axis.
 * Stored in a map keyed by axis tag so it survives axes UI rebuilds.
 */
interface LoopAnimationState {
    active: boolean;
    startTime: number;
    frameId: number | null;
    startValue: number;
}

function uniqueSortedAxisValues(values: number[]): number[] {
    const sorted = values
        .filter((value) => Number.isFinite(value))
        .sort((left, right) => left - right);
    const unique: number[] = [];
    for (const value of sorted) {
        if (
            unique.length === 0 ||
            Math.abs(unique[unique.length - 1] - value) >
                AXIS_SLIDER_DRAWING_VALUE_EPSILON
        ) {
            unique.push(value);
        }
    }
    return unique;
}

/**
 * Magnet snap for stored drawing locations on an axis slider.
 * Disarmed values (rested-on at drag start) pass through until the pointer
 * leaves the snap window, then they arm again.
 */
export function applyAxisSliderDrawingSnap(
    rawValue: number,
    snapValues: number[],
    snapDelta: number,
    disarmedValues: number[]
): { value: number; disarmedValues: number[] } {
    if (
        !Number.isFinite(rawValue) ||
        !Number.isFinite(snapDelta) ||
        snapDelta <= 0
    ) {
        return { value: rawValue, disarmedValues: [...disarmedValues] };
    }

    const stillDisarmed = disarmedValues.filter(
        (point) => Math.abs(rawValue - point) <= snapDelta
    );

    let nearest: number | null = null;
    let nearestDist = Infinity;
    for (const point of snapValues) {
        if (
            stillDisarmed.some(
                (disarmed) =>
                    Math.abs(disarmed - point) <=
                    AXIS_SLIDER_DRAWING_VALUE_EPSILON
            )
        ) {
            continue;
        }
        const dist = Math.abs(rawValue - point);
        if (dist <= snapDelta && dist < nearestDist) {
            nearest = point;
            nearestDist = dist;
        }
    }

    return {
        value: nearest === null ? rawValue : nearest,
        disarmedValues: stillDisarmed
    };
}

export class AxesManager {
    variationSettings: UserspaceLocation;
    axesSection: HTMLElement | null;
    // Animation state
    animationFrames: number;
    isAnimating: boolean;
    animationStartValues: UserspaceLocation;
    animationTargetValues: UserspaceLocation;
    animationCurrentFrame: number;
    fontBytes: Uint8Array | null;
    callbacks: Record<string, Function[]>; // Support multiple callbacks per event
    isSliderActive: boolean;
    isTextFieldChange: boolean;
    pendingSliderMouseUp: boolean;
    lastSliderReleaseTime: number;
    isLoopAnimating: boolean;
    loopAnimationStopCallbacks: (() => void)[];
    /** Per-axis persistent play-loop state (survives axes UI DOM rebuilds). */
    loopAnimationStates: Map<string, LoopAnimationState>;
    /** Drawing-location values disarmed for snap until the pointer leaves them. */
    private sliderSnapDisarmedValues: Map<string, number[]>;
    private globalMouseUpBound: boolean;
    private lastRenderedAxesSignature: string | null;
    private renderGeneration = 0;
    private variationAnimationGeneration = 0;
    private variationAnimationFrameId: number | null = null;
    private variationAnimationTimerId: ReturnType<typeof setTimeout> | null =
        null;

    constructor() {
        this.variationSettings = {}; // Current variation settings
        this.axesSection = null; // Container for axes UI
        // Animation state
        this.animationFrames = parseInt(
            localStorage.getItem('animationFrames') || '10',
            10
        );
        this.isAnimating = false;
        this.animationStartValues = {};
        this.animationTargetValues = {};
        this.animationCurrentFrame = 0;
        this.isSliderActive = false;
        this.isTextFieldChange = false;
        this.pendingSliderMouseUp = false;
        this.lastSliderReleaseTime = 0;
        this.isLoopAnimating = false;
        this.loopAnimationStopCallbacks = [];
        this.loopAnimationStates = new Map();
        this.sliderSnapDisarmedValues = new Map();
        this.globalMouseUpBound = false;
        this.lastRenderedAxesSignature = null;

        this.fontBytes = null; // To be set externally
        this.callbacks = {}; // Array of callbacks for each event
    }

    stopAllLoopAnimations() {
        // Stop via persistent states — handles cases where button DOM was
        // rebuilt while an animation was running.
        for (const state of this.loopAnimationStates.values()) {
            if (state.active) {
                if (state.frameId !== null) {
                    cancelAnimationFrame(state.frameId);
                    state.frameId = null;
                }
                state.active = false;
            }
        }
        // Also call legacy-style stop callbacks for safety.
        if (this.loopAnimationStopCallbacks.length > 0) {
            console.log('[AxesManager] Stopping all loop animations');
            this.loopAnimationStopCallbacks.forEach((stop) => stop());
            this.loopAnimationStopCallbacks = [];
        }
        this.isLoopAnimating = false;
        // Update any remaining button DOM to play icon
        this.syncLoopButtonDom();

        // Trigger sliderMouseUp to finalize
        this.isSliderActive = false;
        if (this.isAnimating) {
            this.pendingSliderMouseUp = true;
        } else {
            this.call('sliderMouseUp');
        }
    }

    /** Sync play/pause button icons in the DOM to match persistent state. */
    private syncLoopButtonDom(): void {
        if (!this.axesSection) return;
        this.axesSection
            .querySelectorAll('.editor-axis-play-button')
            .forEach((btn) => {
                const button = btn as HTMLElement;
                const tag = button.getAttribute('data-axis-tag');
                if (!tag) return;
                const state = this.loopAnimationStates.get(tag);
                if (state?.active) {
                    button.innerHTML =
                        '<span class="material-symbols-outlined">pause</span>';
                    button.classList.add('playing');
                } else {
                    button.innerHTML =
                        '<span class="material-symbols-outlined">play_arrow</span>';
                    button.classList.remove('playing');
                }
            });
    }

    on(event: string, callback: Function) {
        if (!this.callbacks[event]) {
            this.callbacks[event] = [];
        }
        this.callbacks[event].push(callback);
    }

    async call(event: string, ...args: any[]) {
        if (this.callbacks[event]) {
            for (const callback of this.callbacks[event]) {
                try {
                    await callback(...args);
                } catch (error) {
                    console.error(
                        `[AxesManager] Error in ${event} callback:`,
                        error
                    );
                }
            }
        }
    }

    createAxesSection() {
        const axesSection = document.createElement('div');
        axesSection.id = 'glyph-axes-section';
        this.axesSection = axesSection;
        this.lastRenderedAxesSignature = null;
        this.renderGeneration += 1;
        this.variationAnimationGeneration += 1;
        this.cancelScheduledVariationAnimation();
        return axesSection;
    }

    private getFontAxes(): any[] {
        return ((window as any).currentFontModel?.axes || []) as any[];
    }

    private formatAxisCoordinate(value: number): string {
        return Math.round(value).toString();
    }

    private sanitizeIntegerInput(value: string): string {
        const trimmed = value.trimStart();
        if (!trimmed) {
            return '';
        }

        let result = '';
        let hasDigits = false;

        for (let index = 0; index < trimmed.length; index += 1) {
            const char = trimmed[index];
            if (char === '-' && result.length === 0 && !hasDigits) {
                result = '-';
                continue;
            }

            if (/\d/.test(char)) {
                result += char;
                hasDigits = true;
                continue;
            }

            if (hasDigits) {
                break;
            }
        }

        return result;
    }

    private convertAxisValue(
        axisTag: string,
        value: number,
        toUserspace: boolean
    ): number {
        const axes = this.getFontAxes();
        if (!axes.length) return value;
        const loc = (
            toUserspace
                ? designspaceToUserspace({ [axisTag]: value } as never, axes)
                : userspaceToDesignspace({ [axisTag]: value } as never, axes)
        ) as Record<string, number>;
        return loc[axisTag] ?? value;
    }

    private getDesignspaceValueForAxis(axisTag: string, value: number): number {
        return this.convertAxisValue(axisTag, value, false);
    }

    private getUserspaceValueForAxis(axisTag: string, value: number): number {
        return this.convertAxisValue(axisTag, value, true);
    }

    updateAxisSliders(options: { refreshMarks?: boolean } = {}) {
        // Update axis slider positions to match current variationSettings
        if (!this.axesSection) return;

        // Update all sliders
        const sliders = this.axesSection.querySelectorAll(
            '.editor-axis-slider[data-axis-tag]'
        );
        sliders.forEach((slider) => {
            const input = slider as HTMLInputElement;
            const axisTag: string | null = slider.getAttribute('data-axis-tag');
            if (axisTag && this.variationSettings[axisTag] !== undefined) {
                input.value = this.variationSettings[axisTag].toString();

                // Update slider fill
                const min = parseFloat(input.min);
                const max = parseFloat(input.max);
                const value = parseFloat(input.value);
                const span = max - min;
                const percent = span !== 0 ? ((value - min) / span) * 100 : 0;
                input.style.setProperty('--value-percent', `${percent}%`);
                const wrap = input.closest('.editor-axis-slider-wrap');
                if (wrap instanceof HTMLElement) {
                    wrap.style.setProperty('--value-percent', `${percent}%`);
                    this.updateDrawingMarkPassedState(wrap, value, min, max);
                }
            }
        });

        // Update all value labels
        const valueLabels = this.axesSection.querySelectorAll(
            'input[data-axis-tag].editor-axis-value'
        );
        valueLabels.forEach((label: any) => {
            const axisTag: string | null = label.getAttribute('data-axis-tag');
            if (axisTag && this.variationSettings[axisTag] !== undefined) {
                (label as HTMLInputElement).value = this.formatAxisCoordinate(
                    Number(this.variationSettings[axisTag])
                );
            }
        });

        const designspaceValueLabels = this.axesSection.querySelectorAll(
            'input[data-axis-tag].editor-axis-value-designspace'
        );
        designspaceValueLabels.forEach((label: any) => {
            const axisTag: string | null = label.getAttribute('data-axis-tag');
            if (axisTag && this.variationSettings[axisTag] !== undefined) {
                (label as HTMLInputElement).value = this.formatAxisCoordinate(
                    this.getDesignspaceValueForAxis(
                        axisTag,
                        Number(this.variationSettings[axisTag])
                    )
                );
            }
        });
        if (options.refreshMarks !== false) {
            this.refreshAllDrawingLocationMarks();
        }
    }

    /**
     * Editor axis sliders follow the font model's userspace axis ranges.
     * Compiled-font fvar can lag behind Font Info edits (min/max/map), which
     * previously left sliders stuck at the old extrema and made drawing jumps
     * past that stale max interpolate incorrectly.
     */
    private getModelVariationAxes(): VariationAxis[] {
        const fontModel = window.currentFontModel as
            | {
                  axes?: Array<{
                      tag?: string;
                      name?: string | { dflt?: string };
                      min?: number;
                      max?: number;
                      default?: number;
                      hidden?: boolean;
                  }>;
              }
            | null
            | undefined;
        const axes = fontModel?.axes;
        if (!Array.isArray(axes) || axes.length === 0) {
            return [];
        }

        const modelAxes: VariationAxis[] = [];
        for (const axis of axes) {
            if (!axis || axis.hidden || typeof axis.tag !== 'string') {
                continue;
            }
            const min = Number(axis.min);
            const max = Number(axis.max);
            const defaultValue = Number(axis.default);
            if (
                !Number.isFinite(min) ||
                !Number.isFinite(max) ||
                !Number.isFinite(defaultValue)
            ) {
                continue;
            }
            const name =
                typeof axis.name === 'string'
                    ? axis.name
                    : axis.name?.dflt || axis.tag;
            modelAxes.push({
                tag: axis.tag,
                name,
                min,
                max,
                default: defaultValue
            });
        }
        return modelAxes;
    }

    async getVariationAxes(): Promise<VariationAxis[]> {
        const modelAxes = this.getModelVariationAxes();
        if (modelAxes.length > 0) {
            return modelAxes;
        }

        // A loaded static font has no axes. Do not ask the compiled bytes for
        // fvar; a static font has no fvar table, and a failed compile would
        // otherwise log that absence as an error.
        const fontModel = window.currentFontModel as
            { axes?: unknown[] } | null | undefined;
        if (
            fontModel &&
            Array.isArray(fontModel.axes) &&
            fontModel.axes.length === 0
        ) {
            return [];
        }

        if (!this.fontBytes) {
            console.log('[AxesManager]', 'No fontBytes available');
            return [];
        }

        try {
            console.log(
                '[AxesManager]',
                'Getting axes from WASM, fontBytes length:',
                this.fontBytes.length
            );
            const axesJson = get_font_axes(this.fontBytes);
            console.log('[AxesManager]', 'Axes JSON:', axesJson);
            return JSON.parse(axesJson);
        } catch (error) {
            console.error('[AxesManager]', 'Failed to get font axes:', error);
            return [];
        }
    }

    getAxisValue(axisTag: string): number | undefined {
        const value = this.variationSettings[axisTag];
        return value === undefined ? undefined : Number(value);
    }

    setAxisValue(axisTag: string, value: number): void {
        const ranges = this.getModelAxisRanges();
        if (ranges) {
            const axis = ranges.find((range) => range.tag === axisTag);
            if (!axis) {
                return;
            }
            value = clampToAxisRange(value, axis);
        }
        this.variationSettings[axisTag] = value;
        this.updateAxisSliders();
    }

    /**
     * Axis ranges of the loaded font model, or null before a model exists.
     * A static font yields an empty list, so every axis tag is unknown.
     */
    private getModelAxisRanges(): UserspaceAxisRange[] | null {
        const fontModel = window.currentFontModel as
            | { axes?: Parameters<typeof userspaceAxisRanges>[0] }
            | null
            | undefined;
        if (!fontModel || !Array.isArray(fontModel.axes)) {
            return null;
        }
        return userspaceAxisRanges(fontModel.axes);
    }

    /**
     * Restricts `location` to the loaded font's axes (see
     * `reconcileUserspaceLocation`). Without a font model the axes are not
     * known yet, so `fallbackAxes` is used, or the location is kept as-is.
     */
    reconcileLocation(
        location: UserspaceLocation,
        fallbackAxes?: readonly UserspaceAxisRange[]
    ): UserspaceLocation {
        const ranges = this.getModelAxisRanges() ?? fallbackAxes;
        return ranges
            ? reconcileUserspaceLocation(location, ranges)
            : { ...location };
    }

    async updateAxesUI() {
        if (!this.axesSection) return;

        const generation = ++this.renderGeneration;
        const axes = await this.getVariationAxes();
        if (generation !== this.renderGeneration) {
            return;
        }

        // Drop axes the font no longer has (removed in Font Info, restored
        // from a URL or left over from another font) and clamp the rest.
        // The 'updated' event below carries the result into the URL.
        const axisSpecs =
            axes.length > 0
                ? axes.map((axis) => ({
                      tag: axis.tag,
                      min: Number(axis.min),
                      max: Number(axis.max),
                      default: Number(axis.default)
                  }))
                : undefined;
        this.variationSettings = this.reconcileLocation(
            this.variationSettings,
            axisSpecs
        );
        if (this.isAnimating) {
            const nextTagSet = new Set(axes.map((axis) => axis.tag));
            const animTags = Object.keys(this.animationTargetValues);
            const topologyChanged =
                axes.length === 0 ||
                animTags.some((tag) => !nextTagSet.has(tag)) ||
                axes.some((axis) => !(axis.tag in this.animationTargetValues));
            if (topologyChanged) {
                this.variationAnimationGeneration += 1;
                this.cancelScheduledVariationAnimation();
            } else {
                this.animationStartValues = this.reconcileLocation(
                    this.animationStartValues,
                    axisSpecs
                );
                this.animationTargetValues = this.reconcileLocation(
                    this.animationTargetValues,
                    axisSpecs
                );
            }
        }

        if (axes.length === 0) {
            await this.call('updated');
            if (generation !== this.renderGeneration) {
                return;
            }
            if (
                this.lastRenderedAxesSignature !== '' ||
                this.axesSection.childNodes.length > 0
            ) {
                requestAnimationFrame(() => {
                    if (generation !== this.renderGeneration) {
                        return;
                    }
                    this.axesSection!.innerHTML = '';
                    this.lastRenderedAxesSignature = '';
                });
            }
            return; // No variable axes
        }

        const axesSignature = axes
            .map(
                (axis) =>
                    `${axis.tag}|${axis.name || axis.tag}|${Number(axis.min)}|${Number(axis.max)}|${Number(axis.default)}`
            )
            .join('\n');

        if (
            this.lastRenderedAxesSignature === axesSignature &&
            this.axesSection.childNodes.length > 0
        ) {
            this.updateAxisSliders({ refreshMarks: true });
            this.syncLoopButtonDom();
            await this.call('updated');
            return;
        }

        // Build content off-screen first, then swap in one operation
        const tempContainer = document.createElement('div');
        const el = <K extends keyof HTMLElementTagNameMap>(
            tag: K,
            className: string,
            text?: string
        ): HTMLElementTagNameMap[K] => {
            const node = document.createElement(tag);
            node.className = className;
            if (text !== undefined) node.textContent = text;
            return node;
        };
        const createCoordInput = (tag: string, extraClass = '') => {
            const input = el(
                'input',
                extraClass
                    ? `editor-axis-value ${extraClass}`
                    : 'editor-axis-value'
            );
            input.type = 'text';
            input.setAttribute('data-axis-tag', tag);
            input.setAttribute('inputmode', 'numeric');
            return input;
        };

        tempContainer.appendChild(
            el('div', 'editor-section-title', 'Variable Axes')
        );

        const valueColumnsHeader = el('div', 'editor-axis-columns-header');
        valueColumnsHeader.title =
            'US = userspace coordinate used by the editor. DS = designspace coordinate mapped through the axis map.';
        valueColumnsHeader.append(
            el('span', 'editor-axis-columns-spacer'),
            el('span', 'editor-axis-column-label', 'US'),
            el('span', 'editor-axis-column-label', 'DS')
        );
        tempContainer.appendChild(valueColumnsHeader);

        // Create slider for each axis
        axes.forEach((axis: VariationAxis) => {
            const axisContainer = el('div', 'editor-axis-container');
            const labelRow = el('div', 'editor-axis-label-row');
            const axisLabel = el(
                'span',
                'editor-axis-name',
                axis.name || axis.tag
            );
            const valueLabel = createCoordInput(axis.tag);
            const designspaceValueLabel = createCoordInput(
                axis.tag,
                'editor-axis-value-designspace'
            );

            // Play/pause button — get persistent state, create if missing
            const playButton = el('button', 'editor-axis-play-button');
            playButton.setAttribute('data-axis-tag', axis.tag);
            playButton.title = 'Animate axis';

            const state = this.getOrCreateLoopAnimationState(axis.tag);

            const updateButtonIcon = () => {
                playButton.innerHTML = `<span class="material-symbols-outlined">${state.active ? 'pause' : 'play_arrow'}</span>`;
                playButton.classList.toggle('playing', state.active);
            };
            updateButtonIcon();

            const slider = el('input', 'editor-axis-slider');
            slider.type = 'range';
            slider.min = axis.min.toString();
            slider.max = axis.max.toString();
            slider.step = '1';
            slider.setAttribute('data-axis-tag', axis.tag);

            // Reconciled above: present and inside the axis range.
            const initialValue = Number(this.variationSettings[axis.tag]);
            slider.value = initialValue.toString();

            const sliderWrap = el('div', 'editor-axis-slider-wrap');
            const sliderTrack = el('div', 'editor-axis-slider-track');
            sliderTrack.setAttribute('aria-hidden', 'true');
            sliderWrap.append(
                sliderTrack,
                el('div', 'editor-axis-drawing-marks'),
                slider
            );

            // Initialize variation setting
            this.variationSettings[axis.tag] = initialValue;

            const syncAxisValueFields = (userspaceValue: number) => {
                valueLabel.value = this.formatAxisCoordinate(userspaceValue);
                designspaceValueLabel.value = this.formatAxisCoordinate(
                    this.getDesignspaceValueForAxis(axis.tag, userspaceValue)
                );
            };

            syncAxisValueFields(initialValue);

            // Function to update slider fill
            const updateSliderFill = () => {
                const min = parseFloat(slider.min);
                const max = parseFloat(slider.max);
                const theValue = parseFloat(slider.value);
                const percent = ((theValue - min) / (max - min)) * 100;
                slider.style.setProperty('--value-percent', `${percent}%`);
                sliderWrap.style.setProperty('--value-percent', `${percent}%`);
                this.updateDrawingMarkPassedState(
                    sliderWrap,
                    theValue,
                    min,
                    max
                );
            };

            // Set initial fill
            updateSliderFill();
            this.renderDrawingLocationMarks(sliderWrap, axis);

            const animateAxis = () => {
                if (!state.active) return;

                const now = performance.now();
                const elapsed = now - state.startTime;
                const wavelength =
                    (window as any).APP_SETTINGS?.AXIS_ANIMATION_WAVELENGTH ||
                    5000;

                const midpoint = (Number(axis.min) + Number(axis.max)) / 2;
                const amplitude = (Number(axis.max) - Number(axis.min)) / 2;
                let value = midpoint;
                if (amplitude !== 0) {
                    const normalizedStart =
                        (state.startValue - midpoint) / amplitude;
                    const startPhase = Math.asin(
                        Math.max(-1, Math.min(1, normalizedStart))
                    );

                    const sineValue = Math.sin(
                        startPhase + (elapsed / wavelength) * 2 * Math.PI
                    );
                    value = midpoint + sineValue * amplitude;
                }

                // Update slider and value label in current DOM
                slider.value = value.toString();
                syncAxisValueFields(value);
                updateSliderFill();

                // Immediate update — no nested eased animation per tick
                this.variationSettings[axis.tag] = value;
                this.call('onSliderChange', axis.tag, value);
                this.call('animationInProgress');

                state.frameId = requestAnimationFrame(animateAxis);
            };

            playButton.addEventListener('click', async () => {
                if (state.active) {
                    state.active = false;
                    if (state.frameId !== null) {
                        cancelAnimationFrame(state.frameId);
                        state.frameId = null;
                    }
                    updateButtonIcon();
                    this.isLoopAnimating = [
                        ...this.loopAnimationStates.values()
                    ].some((s) => s.active);
                    await this.finishSliderInteraction();
                    return;
                }

                Object.assign(state, {
                    active: true,
                    frameId: null,
                    startTime: performance.now(),
                    startValue: parseFloat(slider.value)
                });
                updateButtonIcon();
                this.isLoopAnimating = true;
                this.isSliderActive = true;
                await this.call('sliderMouseDown');
                // Start animation only if still active (not stopped during await)
                if (state.active) {
                    animateAxis();
                }
            });

            const valueFields = el('div', 'editor-axis-value-fields');
            valueFields.append(valueLabel, designspaceValueLabel);
            labelRow.append(playButton, axisLabel, valueFields);
            axisContainer.append(labelRow, sliderWrap);
            tempContainer.appendChild(axisContainer);

            const bindAxisCoordinateInput = (
                input: HTMLInputElement,
                resolveUserspaceValue: (
                    rawValue: number,
                    fallbackUserspaceValue: number
                ) => number
            ) => {
                input.addEventListener('input', (e) => {
                    const target = e.target as HTMLInputElement;
                    target.value = this.sanitizeIntegerInput(target.value);
                });
                input.addEventListener('change', async (e) => {
                    const target = e.target as HTMLInputElement;
                    const rawValue = parseInt(target.value, 10);
                    const currentUserspaceValue =
                        this.variationSettings[axis.tag] !== undefined
                            ? Number(this.variationSettings[axis.tag])
                            : initialValue;
                    const value = resolveUserspaceValue(
                        rawValue,
                        currentUserspaceValue
                    );
                    syncAxisValueFields(value);
                    slider.value = value.toString();
                    updateSliderFill();
                    this.isTextFieldChange = true;
                    await this.call('sliderMouseDown');
                    this.setVariation(axis.tag, value);
                    this.call('onSliderChange', axis.tag, value);
                });
                input.addEventListener('keydown', (e) => {
                    if (e.key === 'Enter') {
                        (e.target as HTMLInputElement).blur();
                    }
                });
            };

            const clampToAxis = (val: number) =>
                Math.max(Number(axis.min), Math.min(Number(axis.max), val));

            bindAxisCoordinateInput(valueLabel, (raw, fallback) =>
                Number.isNaN(raw) ? fallback : clampToAxis(raw)
            );
            bindAxisCoordinateInput(designspaceValueLabel, (raw, fallback) =>
                clampToAxis(
                    Math.round(
                        Number.isNaN(raw)
                            ? fallback
                            : this.getUserspaceValueForAxis(axis.tag, raw)
                    )
                )
            );

            // Enter preview mode on mousedown
            slider.addEventListener('mousedown', () => {
                this.isSliderActive = true;
                this.disarmSliderSnapAtCurrentValue(axis, slider);
                this.call('sliderMouseDown');
            });

            // Handle both mouseup (for clicks) and change (for drags)
            const handleSliderRelease = () => {
                const now = Date.now();
                // Prevent duplicate calls within 50ms
                if (now - this.lastSliderReleaseTime < 50) {
                    console.log('Ignoring duplicate slider release event');
                    return;
                }
                this.lastSliderReleaseTime = now;

                console.log('slider release handler called', {
                    isSliderActive: this.isSliderActive,
                    isAnimating: this.isAnimating
                });

                void this.finishSliderInteraction();
            };

            // mouseup fires for clicks, change fires after drag ends
            slider.addEventListener('mouseup', handleSliderRelease);
            slider.addEventListener('change', handleSliderRelease);

            // Update on change
            slider.addEventListener('input', (e) => {
                // @ts-ignore
                let value = parseFloat(e.target.value);
                if (!this.isLoopAnimating) {
                    value = this.snapSliderInputValue(axis, slider, value);
                }
                syncAxisValueFields(value);

                // Update slider fill
                updateSliderFill();

                console.log(
                    'Slider input event, calling onSliderChange',
                    axis.tag,
                    value
                );
                this.setVariation(axis.tag, value);
                this.call('onSliderChange', axis.tag, value);
            });
            console.log(
                'Attached input listener to slider for axis:',
                axis.tag
            );
        });

        // Swap content in one frame to prevent flicker
        requestAnimationFrame(() => {
            if (generation !== this.renderGeneration) {
                return;
            }
            this.axesSection!.replaceChildren(...tempContainer.childNodes);
            this.lastRenderedAxesSignature = axesSignature;
        });

        console.log(`Created ${axes.length} variable axis sliders`);

        await this.call('updated');

        // Global mouseup handler to exit preview mode if slider was active
        // This catches cases where mouse is released outside the slider element
        if (!this.globalMouseUpBound) {
            this.globalMouseUpBound = true;
            document.addEventListener('mouseup', () => {
                console.log(
                    'Global mouseup event, isSliderActive:',
                    this.isSliderActive
                );
                if (this.isSliderActive) {
                    void this.finishSliderInteraction();
                }
            });
        }
    }

    private getOrCreateLoopAnimationState(axisTag: string): LoopAnimationState {
        let state = this.loopAnimationStates.get(axisTag);
        if (!state) {
            state = {
                active: false,
                startTime: 0,
                frameId: null,
                startValue: 0
            };
            this.loopAnimationStates.set(axisTag, state);
        }
        return state;
    }

    getStoredDrawingUserspaceValuesForAxis(
        axisTag: string,
        min: number,
        max: number
    ): number[] {
        const fontModel = window.currentFontModel as
            | {
                  axes?: any[];
                  stations?: Array<{
                      id?: string;
                      location?: Record<string, number>;
                  }>;
                  glyphs?: Array<{
                      name?: string;
                      drawings?: any[];
                  }>;
                  findGlyph?: (name: string) => any;
              }
            | null
            | undefined;
        if (!fontModel?.axes?.length) {
            return [];
        }

        const values: number[] = [];
        const addLocation = (
            designLocation: Record<string, number> | undefined
        ) => {
            if (!designLocation) {
                return;
            }
            const userspace = designspaceToUserspace(
                designLocation,
                fontModel.axes || []
            ) as Record<string, number>;
            const value = Number(userspace[axisTag]);
            if (
                Number.isFinite(value) &&
                value >= min - AXIS_SLIDER_DRAWING_VALUE_EPSILON &&
                value <= max + AXIS_SLIDER_DRAWING_VALUE_EPSILON
            ) {
                values.push(Math.min(max, Math.max(min, value)));
            }
        };

        const stationLocationById = new Map<string, Record<string, number>>();
        for (const station of fontModel.stations || []) {
            if (
                station.id &&
                station.location &&
                !stationLocationById.has(station.id)
            ) {
                stationLocationById.set(station.id, station.location);
            }
            addLocation(station.location);
        }

        const glyphCanvas = window.glyphCanvas;
        const rawGlyphName =
            glyphCanvas?.outlineEditor?.currentGlyphName ||
            glyphCanvas?.getCurrentGlyphName?.();
        const glyphName = rawGlyphName
            ? (parseFeatureVariationGlyphName(rawGlyphName)?.baseName ??
              rawGlyphName)
            : null;
        const glyph = glyphName
            ? fontModel.findGlyph?.(glyphName) ||
              fontModel.glyphs?.find(
                  (candidate) => candidate.name === glyphName
              )
            : null;
        for (const drawing of glyph?.drawings || []) {
            if (drawing?.is_background) {
                continue;
            }
            const drawingLocation =
                drawing?.location && Object.keys(drawing.location).length > 0
                    ? drawing.location
                    : stationLocationById.get(
                          drawing?.station?.master || drawing?._station
                      );
            addLocation(drawingLocation);
        }

        return uniqueSortedAxisValues(values);
    }

    private getSliderSnapDeltaUserspace(
        slider: HTMLInputElement,
        min: number,
        max: number
    ): number {
        const width = slider.getBoundingClientRect().width;
        if (!Number.isFinite(width) || width <= 0) {
            return 0;
        }
        const usable = Math.max(1, width - AXIS_SLIDER_THUMB_SIZE_PX);
        return (AXIS_SLIDER_DRAWING_SNAP_PX * (max - min)) / usable;
    }

    private getAxisSnapContext(
        axis: VariationAxis,
        slider: HTMLInputElement
    ): { snapValues: number[]; snapDelta: number } {
        const min = Number(axis.min);
        const max = Number(axis.max);
        return {
            snapValues: this.getStoredDrawingUserspaceValuesForAxis(
                axis.tag,
                min,
                max
            ),
            snapDelta: this.getSliderSnapDeltaUserspace(slider, min, max)
        };
    }

    private disarmSliderSnapAtCurrentValue(
        axis: VariationAxis,
        slider: HTMLInputElement
    ): void {
        const { snapValues, snapDelta } = this.getAxisSnapContext(axis, slider);
        const current = parseFloat(slider.value);
        this.sliderSnapDisarmedValues.set(
            axis.tag,
            snapValues.filter((point) => Math.abs(point - current) <= snapDelta)
        );
    }

    private snapSliderInputValue(
        axis: VariationAxis,
        slider: HTMLInputElement,
        rawValue: number
    ): number {
        const { snapValues, snapDelta } = this.getAxisSnapContext(axis, slider);
        const snapped = applyAxisSliderDrawingSnap(
            rawValue,
            snapValues,
            snapDelta,
            this.sliderSnapDisarmedValues.get(axis.tag) || []
        );
        this.sliderSnapDisarmedValues.set(axis.tag, snapped.disarmedValues);
        if (snapped.value !== rawValue) {
            slider.value = snapped.value.toString();
        }
        return snapped.value;
    }

    private updateDrawingMarkPassedState(
        wrap: HTMLElement,
        value: number,
        min: number,
        max: number
    ): void {
        wrap.querySelectorAll('.editor-axis-drawing-mark').forEach((mark) => {
            const location = Number(
                (mark as HTMLElement).dataset.drawingLocation
            );
            const passed =
                Number.isFinite(location) &&
                (max < min ? location >= value : location <= value);
            mark.classList.toggle('editor-axis-drawing-mark-passed', passed);
        });
    }

    private renderDrawingLocationMarks(
        wrap: HTMLElement,
        axis: VariationAxis
    ): void {
        const marks = wrap.querySelector('.editor-axis-drawing-marks');
        if (!(marks instanceof HTMLElement)) {
            return;
        }
        const min = Number(axis.min);
        const max = Number(axis.max);
        const span = max - min;
        marks.replaceChildren();
        if (!Number.isFinite(span) || span === 0) {
            return;
        }
        const values = this.getStoredDrawingUserspaceValuesForAxis(
            axis.tag,
            min,
            max
        );
        for (const location of values) {
            const mark = document.createElement('span');
            mark.className = 'editor-axis-drawing-mark';
            mark.dataset.drawingLocation = location.toString();
            const t = (location - min) / span;
            mark.style.setProperty('--drawing-location-t', String(t));
            marks.appendChild(mark);
        }
        this.updateDrawingMarkPassedState(
            wrap,
            parseFloat(
                wrap.querySelector<HTMLInputElement>('.editor-axis-slider')
                    ?.value || String(min)
            ),
            min,
            max
        );
    }

    private refreshAllDrawingLocationMarks(): void {
        if (!this.axesSection) {
            return;
        }
        this.axesSection
            .querySelectorAll('.editor-axis-slider-wrap')
            .forEach((wrap) => {
                const slider = wrap.querySelector<HTMLInputElement>(
                    '.editor-axis-slider[data-axis-tag]'
                );
                if (!slider) {
                    return;
                }
                const axisTag = slider.getAttribute('data-axis-tag');
                if (!axisTag) {
                    return;
                }
                this.renderDrawingLocationMarks(wrap as HTMLElement, {
                    tag: axisTag,
                    name: axisTag,
                    min: parseFloat(slider.min),
                    max: parseFloat(slider.max),
                    default: parseFloat(slider.value)
                });
            });
    }

    private finishSliderInteraction() {
        this.isSliderActive = false;
        if (this.isAnimating) {
            this.pendingSliderMouseUp = true;
            return;
        }
        return this.call('sliderMouseUp');
    }

    setVariation(axisTag: string, value: number) {
        this._setupAnimation({ [axisTag]: value });
    }

    private cancelScheduledVariationAnimation(): void {
        if (this.variationAnimationTimerId !== null) {
            clearTimeout(this.variationAnimationTimerId);
            this.variationAnimationTimerId = null;
        }
        if (this.variationAnimationFrameId !== null) {
            cancelAnimationFrame(this.variationAnimationFrameId);
            this.variationAnimationFrameId = null;
        }
        this.isAnimating = false;
        this.pendingSliderMouseUp = false;
        this.isTextFieldChange = false;
    }

    _setupAnimation(newSettings: UserspaceLocation) {
        this.cancelScheduledVariationAnimation();
        const generation = ++this.variationAnimationGeneration;
        if (this.isAnimating) {
            this.isAnimating = false;
        }

        this.animationStartValues = { ...this.variationSettings };
        this.animationTargetValues = {
            ...this.variationSettings,
            ...newSettings
        };
        this.animationCurrentFrame = 0;
        this.isAnimating = true;
        this.animateVariation(generation);
    }

    async animateVariation(
        generation: number = this.variationAnimationGeneration
    ) {
        if (
            !this.isAnimating ||
            generation !== this.variationAnimationGeneration
        ) {
            return;
        }

        this.animationCurrentFrame++;
        const progress = Math.min(
            this.animationCurrentFrame / this.animationFrames,
            1.0
        );

        // Ease-out cubic for smoother animation
        const easedProgress = 1 - Math.pow(1 - progress, 3);

        // Interpolate all axes
        for (const axisTag in this.animationTargetValues) {
            const targetValue = Number(this.animationTargetValues[axisTag]);
            const rawStart = this.animationStartValues[axisTag];
            const startValue =
                rawStart !== undefined ? Number(rawStart) : targetValue;
            this.variationSettings[axisTag] =
                startValue + (targetValue - startValue) * easedProgress;
        }

        // Update sliders during animation (skip rebuilding drawing marks per frame)
        this.updateAxisSliders({ refreshMarks: false });
        // Skip rendering on frame 1 (just after setup) to prevent jitter
        // Frame 1 would show the target drawing at near-start position which causes a flash
        if (this.animationCurrentFrame > 1) {
            this.call('animationInProgress');
        }

        if (progress < 1.0) {
            const delay =
                (window as any).APP_SETTINGS?.OUTLINE_EDITOR
                    ?.INTERPOLATION_ANIMATION_DELAY || 0;
            if (delay > 0) {
                this.variationAnimationTimerId = setTimeout(() => {
                    this.variationAnimationTimerId = null;
                    if (
                        !this.isAnimating ||
                        generation !== this.variationAnimationGeneration
                    ) {
                        return;
                    }
                    this.variationAnimationFrameId = requestAnimationFrame(
                        () => {
                            this.variationAnimationFrameId = null;
                            this.animateVariation(generation);
                        }
                    );
                }, delay);
            } else {
                this.variationAnimationFrameId = requestAnimationFrame(() => {
                    this.variationAnimationFrameId = null;
                    this.animateVariation(generation);
                });
            }
        } else {
            // Ensure we end exactly at target values
            this.variationSettings = { ...this.animationTargetValues };
            this.updateAxisSliders(); // Update slider UI to match final values

            // If this was a text field change, trigger drawing selection now
            if (this.isTextFieldChange) {
                this.isTextFieldChange = false;
                this.call('textFieldAnimationComplete');
            }

            // If slider was released during animation, trigger sliderMouseUp now
            if (this.pendingSliderMouseUp) {
                console.log(
                    '[Variations] Animation complete, triggering deferred sliderMouseUp'
                );
                this.pendingSliderMouseUp = false;
                this.call('sliderMouseUp');
            }

            this.call('animationComplete');

            // Clear isAnimating AFTER deferred sliderMouseUp and animationComplete
            // Always clear isAnimating when animation completes, regardless of isSliderActive state
            // The isSliderActive flag is managed separately by mousedown/mouseup handlers
            this.isAnimating = false;
        }
    }
}
