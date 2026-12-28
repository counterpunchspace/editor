/**
 * Contextual positioning on the canvas: rules that move a glyph only between
 * certain neighbours. The rules live in the feature code; this controller finds
 * where they act in the text, lets the user drag the glyphs they move, and
 * writes the result back into the code.
 *
 * While a glyph is dragged the shaped text is shifted in place. The font is
 * written once, when the pointer or the arrow keys rest, and the shift is held
 * until the text shaped with the new font arrives.
 */

import {
    GlyphsNotLoadedError,
    type Font,
    type Station
} from '../babelfont-model';
import type { GlyphCanvas } from '../glyph-canvas';
import fontManager from '../font-manager';
import {
    getRustDocRevision,
    type PositioningAmounts,
    type PositioningRule,
    type PositioningRuleEdit,
    type PositioningRuleKind,
    type PositioningRules,
    type PositioningSlotSpec
} from '../rust-doc-store';
import {
    collectOperandKerningGroupMemberships,
    resolvePreferredKerningPairValue
} from '../kerning-utils';
import { Logger } from '../logger';
import APP_SETTINGS from '../settings';
import type { BoundsRect } from '../glyph-path-geometry';
import { reportRefusedEdit } from './edit-refusal-notice';
import {
    amountsAt,
    collectGlyphRuns,
    hitsInText,
    ignoredGlyphs,
    isKerningRule,
    kerningAmounts,
    movedGlyphs,
    movingSlots,
    NO_AMOUNTS,
    rolesInRule,
    shiftsFor,
    findSameRule,
    slotRoles,
    type ExistingRule,
    withGroupNames,
    type GlyphRun,
    type MarkLookup,
    type PositioningHit,
    type SlotRole
} from './positioning-hits';
import { PositioningExampleFinder } from './positioning-examples';
import {
    openIgnoredMarkMenu,
    renderPositioningPanel,
    renderPositioningSidebar,
    syncPositioningAmountFields
} from './positioning-panel';
import type { RendererThemePalette } from './renderer';
import type { ShapedGlyph } from './textrun';

const console = new Logger('ContextualPositioning');
const NUDGE_COMMIT_MS = 400;
/** Longest a finished change is shown without a font that contains it. */
const COMPILE_WAIT_MS = 10_000;
const HANDLE_HIT_RADIUS = 14;
const BAR_WIDTH = 18;
const BAR_HEIGHT = 4;
const EMPTY_RULES: PositioningRules = {
    rules: [],
    numbers: {},
    kerningGroups: {}
};

type Selection =
    | { kind: 'none' }
    | {
          kind: 'rule';
          ruleId: string;
          /** Which of the rule’s places in the text. */
          occurrence: number;
          /** The slot being moved. */
          slot: number;
          /** Whether the user agreed to change the rules that share a value. */
          scope: 'undecided' | 'all';
      };

/** A change of one rule’s value that the shaped text does not contain yet. */
interface Change {
    ruleId: string;
    slot: number;
    stationId: string;
    /** What the current shape contains, what the font holds, what is shown. */
    shaped: PositioningAmounts<number>;
    written: PositioningAmounts<number>;
    target: PositioningAmounts<number>;
    /** The first moved glyph as shaped, to recognise a newer shape by. */
    reference: { dx: number; dy: number; ax: number };
    /** The shape the target is drawn into, and its untouched positions. */
    glyphs: ShapedGlyph[];
    originals: Map<ShapedGlyph, { dx: number; dy: number; ax: number }>;
}

type Interaction =
    | { kind: 'idle' }
    | {
          kind: 'dragging';
          change: Change;
          startX: number;
          startY: number;
          startValue: PositioningAmounts<number>;
      }
    | { kind: 'nudging'; change: Change; timer: number }
    | { kind: 'asking'; change: Change }
    | { kind: 'compiling'; change: Change; timer: number };

type ExampleView =
    | { kind: 'closed' }
    /** Features to go back to when the example closes; `null` if unchanged. */
    | { kind: 'open'; ruleId: string; restoreFeatures: string[] | null };

export interface PositioningHandle {
    x: number;
    y: number;
    fromX: number;
    fromY: number;
    /** Lower edge of the glyph, so the amounts stay readable below it. */
    bottom: number;
    kerning: boolean;
}

export interface CreationChoice {
    edit: Extract<PositioningRuleEdit, { op: 'create' }>;
    isRTL: boolean;
    /** Index into the shaped glyphs, per slot of the new rule. */
    glyphs: number[];
    /** What each slot does, as shown to the user. */
    roles: SlotRole[];
    /** Those glyphs, and the ones between and on them. */
    shown: number[];
    /** The rule that already does this here. */
    existing: ExistingRule | null;
}

/** The part of the text a new rule would act in, in font units. */
export interface ChoicePicture {
    glyphs: { path: string; x: number; y: number; role: SlotRole | null }[];
    box: BoundsRect;
}

const isJoinedForm = (glyphName: string): boolean =>
    /\.(init|medi|fina)(\.|$)/.test(glyphName);

export class ContextualPositioningController {
    readonly examples: PositioningExampleFinder;
    private selection: Selection = { kind: 'none' };
    private interaction: Interaction = { kind: 'idle' };
    private exampleView: ExampleView = { kind: 'closed' };
    private hovered: 'none' | 'handle' | 'bar' | 'ignoredMark' = 'none';
    private rulesMemo: { key: string; rules: PositioningRules } | null = null;
    private hitsMemo: {
        rules: PositioningRules;
        glyphs: ShapedGlyph[];
        names: string[];
        lines: object;
        runs: GlyphRun[];
        hits: PositioningHit[];
    } | null = null;
    /** The shaped names whose glyphs were last checked for being loaded. */
    private checkedNames: string[] | null = null;
    private anchorMemo = new Map<string, readonly string[]>();
    private uiSignature = '';
    private uiFrame: number | null = null;
    private sidebar: HTMLElement | null = null;
    private exampleBar: HTMLElement | null = null;

    constructor(private readonly gc: GlyphCanvas) {
        this.examples = new PositioningExampleFinder(gc, () =>
            this.refreshPanel()
        );
        window.addEventListener('editorTabsChanged', this.onTabsChanged);
    }

    destroy(): void {
        window.removeEventListener('editorTabsChanged', this.onTabsChanged);
        document.removeEventListener('mousemove', this.onDragMove);
        document.removeEventListener('mouseup', this.onDragEnd);
        if (this.uiFrame !== null) cancelAnimationFrame(this.uiFrame);
        this.clearTimer();
        this.examples.destroy();
        this.exampleBar?.remove();
    }

    // ── What the font and the text say ───────────────────────────────────────

    get font(): Font | null {
        return fontManager.currentFont?.fontModel ?? null;
    }

    get rules(): PositioningRules {
        const font = this.font;
        if (!font) return EMPTY_RULES;
        const key = `${font.docHandle}:${getRustDocRevision(font.docHandle)}`;
        if (this.rulesMemo?.key !== key) {
            this.rulesMemo = { key, rules: font.positioningRules() };
            this.anchorMemo.clear();
        }
        return this.rulesMemo.rules;
    }

    get hits(): PositioningHit[] {
        return this.matchText().hits;
    }

    private matchText(): { runs: GlyphRun[]; hits: PositioningHit[] } {
        const textRun = this.gc.textRunEditor;
        const rules = this.rules;
        if (!textRun || !this.font || rules.rules.length === 0)
            return { runs: [], hits: [] };
        const memo = this.hitsMemo;
        const { shapedGlyphs, glyphNameBuffer, visualLines } = textRun;
        if (
            memo?.rules === rules &&
            memo.glyphs === shapedGlyphs &&
            memo.names === glyphNameBuffer &&
            memo.lines === visualLines
        )
            return memo;
        const runs = collectGlyphRuns(shapedGlyphs, (cluster) =>
            textRun.isPositionRTL(cluster)
        );
        const names = runs.map((run) =>
            run.indices.map((index) => glyphNameBuffer[index] ?? '.notdef')
        );
        this.hitsMemo = {
            rules,
            glyphs: shapedGlyphs,
            names: glyphNameBuffer,
            lines: visualLines,
            runs,
            hits: hitsInText(runs, this.font.matchPositioningRules(names))
        };
        return this.hitsMemo;
    }

    /**
     * A partly loaded font may lack glyphs that are in the shaped text, such as
     * final forms. Which of them are marks decides where a rule applies.
     */
    private loadShownGlyphs(): void {
        const font = this.font;
        const names = this.gc.textRunEditor?.glyphNameBuffer;
        if (!font || !names || names === this.checkedNames) return;
        this.checkedNames = names;
        if (!fontManager.isHydrationSparse()) return;
        const missing = [...new Set(names)].filter(
            (name) => !font.findGlyph(name) && font._hasKnownGlyphName(name)
        );
        if (missing.length === 0) return;
        void fontManager
            .ensureSparseHydration({ glyphNames: missing, purpose: 'ui' })
            .then(() => {
                if (this.font !== font) return;
                this.hitsMemo = null;
                this.anchorMemo.clear();
                this.uiSignature = '';
                this.refreshPanel();
                this.gc.render();
            })
            .catch((error: unknown) =>
                console.warn('Could not load the glyphs in the text', error)
            );
    }

    private readonly marks: MarkLookup = {
        isMark: (name) => this.font?.findGlyph(name)?.category === 'Mark',
        anchors: (name) => {
            const known = this.anchorMemo.get(name);
            if (known) return known;
            const drawing = this.font?.findGlyph(name)?.drawings?.[0];
            const anchors = (drawing?.anchors ?? []).flatMap((anchor) =>
                anchor.name ? [anchor.name] : []
            );
            this.anchorMemo.set(name, anchors);
            return anchors;
        }
    };

    get station(): Station | null {
        return this.gc.getSelectedTextModeKerningStation();
    }

    get selectedRule(): PositioningRule | null {
        const selection = this.selection;
        if (selection.kind === 'none') return null;
        return (
            this.rules.rules.find((rule) => rule.id === selection.ruleId) ??
            null
        );
    }

    get hasSelection(): boolean {
        return this.selection.kind === 'rule' && !this.gc.outlineEditor.active;
    }

    get selectedSlot(): number {
        return this.selection.kind === 'rule' ? this.selection.slot : -1;
    }

    get isAsking(): boolean {
        return this.interaction.kind === 'asking';
    }

    /** The selected rule’s places in the text, and which one is shown. */
    get places(): { hits: PositioningHit[]; current: number } {
        const selection = this.selection;
        if (selection.kind === 'none') return { hits: [], current: -1 };
        const hits = this.hits.filter((hit) => hit.ruleId === selection.ruleId);
        return {
            hits,
            current: Math.min(selection.occurrence, hits.length - 1)
        };
    }

    get selectedHit(): PositioningHit | null {
        const { hits, current } = this.places;
        return hits[current] ?? null;
    }

    glyphName(index: number): string {
        return this.gc.textRunEditor?.glyphNameBuffer[index] ?? '';
    }

    /** Feature code as shown to the user. */
    shownCode(code: string): string {
        return withGroupNames(code, this.rules.kerningGroups);
    }

    /** All rules in a rule’s lookup, itself included, in the order they apply. */
    rulesInLookup(rule: PositioningRule): PositioningRule[] {
        return this.rules.rules.filter(
            (other) =>
                other.lookup === rule.lookup &&
                other.featureIndex === rule.featureIndex &&
                other.prefixName === rule.prefixName
        );
    }

    ruleLabel(rule: PositioningRule): string {
        const siblings = this.rulesInLookup(rule);
        const name = rule.lookup || rule.featureTag;
        return siblings.length > 1
            ? `${name} · ${siblings.findIndex((other) => other.id === rule.id) + 1}`
            : name;
    }

    /** Amounts of a slot as shown now, including a change being made. */
    shownAmounts(
        rule: PositioningRule,
        slot: number
    ): PositioningAmounts<number> | null {
        const change = this.change;
        if (change?.ruleId === rule.id && change.slot === slot)
            return change.target;
        const station = this.station;
        return station?.id
            ? amountsAt(rule, slot, this.rules.numbers, station.id)
            : null;
    }

    /** Everything rules add to a glyph: its own moves and its carriers’. */
    totalShift(index: number): { dx: number; dy: number; ax: number } {
        const total = { dx: 0, dy: 0, ax: 0 };
        for (const hit of this.hits) {
            const rule = this.rules.rules.find((r) => r.id === hit.ruleId);
            const run = this.runOf(hit);
            if (!rule || !run) continue;
            for (const slot of movingSlots(rule)) {
                const amounts = this.shownAmounts(rule, slot);
                if (!amounts) continue;
                for (const shift of this.shifts(run, hit.glyphs[slot], amounts))
                    if (shift.index === index) {
                        total.dx += shift.dx;
                        total.dy += shift.dy;
                        total.ax += shift.ax;
                    }
            }
        }
        return total;
    }

    /** Other rules that move the same glyph in the same place. */
    otherRulesAt(index: number): PositioningRule[] {
        const ids = new Set(
            this.hits
                .filter((hit) => {
                    const rule = this.rules.rules.find(
                        (r) => r.id === hit.ruleId
                    );
                    return (
                        rule &&
                        movingSlots(rule).some(
                            (slot) => hit.glyphs[slot] === index
                        )
                    );
                })
                .map((hit) => hit.ruleId)
        );
        return this.rules.rules.filter(
            (rule) => ids.has(rule.id) && rule.id !== this.selectedRule?.id
        );
    }

    /** The pair kerning a kerning rule adds to, such as `T A, −40`. */
    pairKerning(hit: PositioningHit): string | null {
        const font = this.font;
        const station = this.station;
        const run = this.runOf(hit);
        const index = hit.glyphs[this.selectedSlot];
        if (!font || !station || !run) return null;
        const after = run.indices.slice(run.indices.indexOf(index) + 1);
        const next = after.find((i) => !this.marks.isMark(this.glyphName(i)));
        if (next === undefined) return null;
        const names = [this.glyphName(index), this.glyphName(next)];
        const [first, second] = names.map((name, i) => [
            name,
            ...collectOperandKerningGroupMemberships(
                font,
                name,
                i === 0 ? 'first' : 'second',
                hit.isRTL
            ).map((group) => `@${group}`)
        ]);
        const value = resolvePreferredKerningPairValue(
            hit.isRTL ? station.kerning_rtl : station.kerning,
            first,
            second
        );
        return value
            ? `${names.join(' ')}, ${String(value).replace('-', '−')}`
            : null;
    }

    private runOf(hit: PositioningHit): GlyphRun | undefined {
        return this.matchText().runs.find((run) =>
            run.indices.includes(hit.glyphs[0])
        );
    }

    private shifts(
        run: GlyphRun,
        index: number,
        amounts: PositioningAmounts<number>
    ) {
        return shiftsFor(
            run,
            index,
            amounts,
            this.gc.textRunEditor?.glyphNameBuffer ?? [],
            this.marks
        );
    }

    /** Why the selected rule’s value cannot be changed right now. */
    get lockedReason(): string | null {
        const rule = this.selectedRule;
        if (!rule) return null;
        if (rule.readOnlyReason) return rule.readOnlyReason;
        const station = this.station;
        if (!station?.id) return 'Select an exact station to move glyphs';
        if (!amountsAt(rule, this.selectedSlot, this.rules.numbers, station.id))
            return 'This amount is an expression. Edit it in the feature code.';
        return null;
    }

    // ── Selecting ────────────────────────────────────────────────────────────

    select(ruleId: string, occurrence = 0, slot?: number): void {
        this.settle();
        const rule = this.rules.rules.find((r) => r.id === ruleId);
        if (!rule) return;
        this.selection = {
            kind: 'rule',
            ruleId,
            occurrence,
            slot: slot ?? movingSlots(rule)[0] ?? 0,
            scope: 'undecided'
        };
        this.examples.request(rule);
        this.revealSelectedHit();
        this.refreshPanel();
        this.gc.render();
    }

    selectSlot(slot: number): void {
        if (this.selection.kind !== 'rule') return;
        this.settle();
        this.selection.slot = slot;
        this.refreshPanel();
        this.gc.render();
    }

    deselect(): void {
        if (this.selection.kind === 'none') return;
        this.settle();
        this.selection = { kind: 'none' };
        this.refreshPanel();
        this.gc.render();
    }

    step(by: 1 | -1): void {
        const { hits, current } = this.places;
        if (this.selection.kind !== 'rule' || hits.length < 2) return;
        this.settle();
        this.selection.occurrence = (current + by + hits.length) % hits.length;
        this.revealSelectedHit();
        this.refreshPanel();
        this.gc.render();
    }

    /** From the list: go to the rule in the text, or to its example. */
    open(ruleId: string): void {
        this.select(ruleId);
        if (this.places.hits.length === 0) void this.openFirstExample(ruleId);
    }

    private revealSelectedHit(): void {
        const hit = this.selectedHit;
        const viewport = this.gc.viewportManager;
        if (!hit || !viewport) return;
        const { x, y } = this.glyphCentre(hit.glyphs[this.selectedSlot]);
        const frame = this.gc.getCanvasContentFrame();
        const screenX = x * viewport.scale + viewport.panX;
        const screenY = -y * viewport.scale + viewport.panY;
        const margin = 40;
        if (
            screenX < frame.left + margin ||
            screenX > frame.left + frame.width - margin
        )
            viewport.panX += frame.left + frame.width / 2 - screenX;
        if (
            screenY < frame.top + margin ||
            screenY > frame.top + frame.height - margin
        )
            viewport.panY += frame.top + frame.height / 2 - screenY;
    }

    // ── Examples ─────────────────────────────────────────────────────────────

    private async openFirstExample(ruleId: string): Promise<void> {
        const rule = this.rules.rules.find((r) => r.id === ruleId);
        if (!rule) return;
        const found = await this.examples.find(rule);
        const selection = this.selection;
        if (selection.kind !== 'rule' || selection.ruleId !== ruleId) return;
        if (found?.examples[0]) this.openExample(found.examples[0].text);
    }

    /** Show a text that uses the selected rule in a tab the font never saves. */
    openExample(text: string): void {
        const rule = this.selectedRule;
        const tabs = this.gc.editorTabs;
        if (!rule || !tabs) return;
        this.settle();
        const wanted = rule.example?.features ?? [];
        const features = this.gc.featuresManager;
        const enabled = Object.keys(features?.featureSettings ?? {}).filter(
            (tag) => features?.featureSettings[tag]
        );
        const missing = wanted.filter((tag) => !enabled.includes(tag));
        const restore =
            this.exampleView.kind === 'open'
                ? this.exampleView.restoreFeatures
                : missing.length > 0
                  ? enabled
                  : null;
        tabs.openTemporaryTab(text);
        this.exampleView = {
            kind: 'open',
            ruleId: rule.id,
            restoreFeatures: restore
        };
        if (missing.length > 0)
            void features?.setEnabledFeatures([...enabled, ...missing]);
        if (this.selection.kind === 'rule') this.selection.occurrence = 0;
        this.renderExampleBar();
        this.refreshPanel();
    }

    private onTabsChanged = (): void => {
        if (
            this.exampleView.kind === 'open' &&
            !this.gc.editorTabs?.hasTemporaryTab
        ) {
            const { restoreFeatures } = this.exampleView;
            this.exampleView = { kind: 'closed' };
            if (restoreFeatures)
                void this.gc.featuresManager?.setEnabledFeatures(
                    restoreFeatures
                );
        }
        this.renderExampleBar();
    };

    private renderExampleBar(): void {
        this.exampleBar?.remove();
        this.exampleBar = null;
        if (this.exampleView.kind === 'closed' || !this.gc.primarySlot) return;
        const bar = document.createElement('div');
        bar.className = 'positioning-example-bar';
        const note = document.createElement('span');
        note.textContent = 'Example for this rule';
        const button = (label: string, act: () => void) => {
            const el = document.createElement('button');
            el.type = 'button';
            el.className = 'positioning-button';
            el.textContent = label;
            el.addEventListener('click', act);
            return el;
        };
        bar.append(
            note,
            button('Back to my text', () => {
                this.deselect();
                this.gc.editorTabs?.closeTemporaryTab();
            }),
            button('Keep as tab', () => this.gc.editorTabs?.keepTemporaryTab())
        );
        this.exampleBar = bar;
        this.gc.primarySlot.appendChild(bar);
    }

    // ── Changing a value ─────────────────────────────────────────────────────

    private get change(): Change | null {
        return this.interaction.kind === 'idle'
            ? null
            : this.interaction.change;
    }

    private clearTimer(): void {
        if (
            this.interaction.kind === 'nudging' ||
            this.interaction.kind === 'compiling'
        )
            window.clearTimeout(this.interaction.timer);
    }

    /** Start changing the selected slot, on top of a change still compiling. */
    private beginChange(): Change | null {
        const rule = this.selectedRule;
        const hit = this.selectedHit;
        const station = this.station;
        const textRun = this.gc.textRunEditor;
        if (!rule || !hit || !station?.id || !textRun || this.lockedReason)
            return null;
        if (window.cloudPlugin?.canMutateCurrentAsset?.() === false)
            return null;
        const slot = this.selectedSlot;
        const running = this.change;
        if (running) {
            if (running.ruleId === rule.id && running.slot === slot) {
                this.clearTimer();
                return running;
            }
            this.settle();
            this.dropChange();
        }
        const amounts = amountsAt(rule, slot, this.rules.numbers, station.id);
        if (!amounts) return null;
        const { dx, dy, ax } =
            textRun.shapedGlyphs[this.places.hits[0].glyphs[slot]];
        return {
            ruleId: rule.id,
            slot,
            stationId: station.id,
            shaped: amounts,
            written: amounts,
            target: amounts,
            reference: { dx, dy, ax },
            glyphs: textRun.shapedGlyphs,
            originals: new Map()
        };
    }

    /** Put the shown positions of a change into the shaped text. */
    private showChange(change: Change): void {
        const textRun = this.gc.textRunEditor;
        if (!textRun) return;
        for (const [glyph, original] of change.originals)
            Object.assign(glyph, original);
        change.originals.clear();
        const delta = change.target.map(
            (value, i) => value - change.shaped[i]
        ) as PositioningAmounts<number>;
        const hits = this.hits.filter((hit) => hit.ruleId === change.ruleId);
        for (const hit of hits) {
            const run = this.runOf(hit);
            if (!run) continue;
            for (const shift of this.shifts(
                run,
                hit.glyphs[change.slot],
                delta
            )) {
                const glyph = textRun.shapedGlyphs[shift.index];
                if (!change.originals.has(glyph)) {
                    const { dx, dy, ax } = glyph;
                    change.originals.set(glyph, { dx, dy, ax });
                }
                glyph.dx += shift.dx;
                glyph.dy += shift.dy;
                glyph.ax += shift.ax;
            }
        }
        const rule = this.rules.rules.find((r) => r.id === change.ruleId);
        if (rule && change.target[2] !== change.shaped[2]) this.relayout();
        else if (rule && isKerningRule(rule)) this.relayout();
    }

    private relayout(): void {
        const textRun = this.gc.textRunEditor;
        if (!textRun) return;
        const memo = this.hitsMemo;
        textRun.applyMultilineLayout();
        textRun.buildClusterMap();
        textRun.updateCursorVisualPosition();
        // Same glyphs, new line boxes: the matches still hold.
        if (memo?.glyphs === textRun.shapedGlyphs)
            memo.lines = textRun.visualLines;
    }

    /**
     * Before painting: a reshape replaces the shaped text. Either it contains
     * the change now, or the change has to be drawn into it again.
     */
    syncPreview(): void {
        this.loadShownGlyphs();
        const change = this.change;
        const textRun = this.gc.textRunEditor;
        if (!change || !textRun || change.glyphs === textRun.shapedGlyphs)
            return;
        change.glyphs = textRun.shapedGlyphs;
        change.originals.clear();
        const hit = this.hits.find((h) => h.ruleId === change.ruleId);
        const glyph = hit && textRun.shapedGlyphs[hit.glyphs[change.slot]];
        if (!glyph || this.station?.id !== change.stationId) {
            this.clearTimer();
            this.interaction = { kind: 'idle' };
            return;
        }
        const { dx, dy, ax } = glyph;
        const arrived = [
            dx - change.reference.dx,
            dy - change.reference.dy,
            ax - change.reference.ax
        ].every(
            (moved, i) =>
                Math.abs(moved - (change.written[i] - change.shaped[i])) <= 1
        );
        if (arrived) {
            change.shaped = change.written;
            change.reference = { dx, dy, ax };
        }
        if (this.interaction.kind === 'compiling' && arrived) {
            this.clearTimer();
            this.interaction = { kind: 'idle' };
            this.scheduleUi();
            return;
        }
        this.showChange(change);
    }

    private setTarget(
        change: Change,
        target: PositioningAmounts<number>
    ): void {
        change.target = target;
        this.showChange(change);
        syncPositioningAmountFields(this, this.gc.propertyPanel);
        this.gc.render();
    }

    /** Set one shown amount, as typed into the panel. */
    setAmount(field: 'x' | 'y' | 'kern', value: number): void {
        const change = this.beginChange();
        const hit = this.selectedHit;
        if (!change || !hit || !Number.isFinite(value)) return;
        this.interaction = { kind: 'nudging', change, timer: 0 };
        const target: PositioningAmounts<number> = [...change.target];
        if (field === 'kern') {
            const [x, , ax] = kerningAmounts(value, hit.isRTL);
            target[0] = x;
            target[2] = ax;
        } else target[field === 'x' ? 0 : 1] = value;
        this.setTarget(change, target);
        this.commit(change);
    }

    private nudge(dx: number, dy: number): void {
        const change = this.beginChange();
        if (!change) return;
        const target = this.moved(change.target, dx, dy);
        this.interaction = {
            kind: 'nudging',
            change,
            timer: window.setTimeout(() => this.commit(change), NUDGE_COMMIT_MS)
        };
        this.setTarget(change, target);
    }

    /** `amounts` after moving the handle by `dx`, `dy` font units. */
    private moved(
        amounts: PositioningAmounts<number>,
        dx: number,
        dy: number
    ): PositioningAmounts<number> {
        const rule = this.selectedRule;
        const [x, y, ax, ay] = amounts;
        if (!rule || !isKerningRule(rule))
            return [Math.round(x + dx), Math.round(y + dy), ax, ay];
        const isRTL = this.selectedHit?.isRTL ?? false;
        return kerningAmounts(Math.round(ax + (isRTL ? -dx : dx)), isRTL);
    }

    /** Write a finished change, or ask first when other rules share it. */
    private commit(change: Change): void {
        this.clearTimer();
        if (change.target.every((value, i) => value === change.written[i])) {
            this.holdUntilCompiled(change);
            return;
        }
        const rule = this.rules.rules.find((r) => r.id === change.ruleId);
        if (
            rule &&
            rule.sharedWith.length > 0 &&
            this.selection.kind === 'rule' &&
            this.selection.scope === 'undecided'
        ) {
            this.interaction = { kind: 'asking', change };
            this.refreshPanel();
            return;
        }
        this.write(change, false);
    }

    answerScope(answer: 'all' | 'one' | 'cancel'): void {
        if (this.interaction.kind !== 'asking') return;
        const { change } = this.interaction;
        if (answer === 'cancel') {
            this.dropChange();
            this.refreshPanel();
            this.gc.render();
            return;
        }
        if (answer === 'all' && this.selection.kind === 'rule')
            this.selection.scope = 'all';
        this.write(change, answer === 'one');
    }

    private write(change: Change, onlyThisRule: boolean): void {
        const before = change.written;
        try {
            this.font?.editPositioningRule({
                op: 'setValue',
                ruleId: change.ruleId,
                onlyThisRule,
                value: {
                    slot: change.slot,
                    stationId: change.stationId,
                    amounts: change.target.map((value, i) =>
                        value === before[i] ? null : value
                    ) as PositioningAmounts<number | null>
                }
            });
        } catch (error) {
            reportRefusedEdit(error);
            this.dropChange();
            this.gc.render();
            return;
        }
        this.scheduleUi();
        change.written = change.target;
        this.holdUntilCompiled(change);
        this.refreshPanel();
    }

    private holdUntilCompiled(change: Change): void {
        if (change.shaped.every((value, i) => value === change.written[i])) {
            this.interaction = { kind: 'idle' };
            return;
        }
        this.interaction = {
            kind: 'compiling',
            change,
            timer: window.setTimeout(() => {
                // Show what the font does, not what was asked for.
                this.dropChange();
                this.gc.textRunEditor?.shapeText();
            }, COMPILE_WAIT_MS)
        };
    }

    /** Write arrow-key moves still waiting for the next key; a save needs them. */
    commitPendingNudge(): void {
        if (this.interaction.kind === 'nudging')
            this.commit(this.interaction.change);
    }

    /** Write a change the user has finished making; keep an open question. */
    private settle(): void {
        this.commitPendingNudge();
        if (this.interaction.kind === 'asking') this.dropChange();
    }

    /** Take a change back out of the shaped text. */
    private dropChange(): void {
        const change = this.change;
        this.clearTimer();
        this.interaction = { kind: 'idle' };
        if (!change) return;
        change.target = change.shaped;
        if (change.glyphs === this.gc.textRunEditor?.shapedGlyphs)
            this.showChange(change);
    }

    // ── Editing rules ────────────────────────────────────────────────────────

    /**
     * Apply an edit to a rule’s shape; `null` when it was refused. A mark filter
     * needs the category of every glyph in it, so missing ones are loaded.
     */
    private async edit(
        edit: PositioningRuleEdit
    ): Promise<{ ruleId: string | null } | null> {
        const font = this.font;
        if (!font) return null;
        const apply = () => {
            // The rule is written into the code as it was typed so far.
            window.fontInfoManager?.flushPendingFeatureCodeCommit?.();
            const ruleId = font.editPositioningRule(edit);
            this.scheduleUi();
            return { ruleId };
        };
        try {
            try {
                return apply();
            } catch (error) {
                if (!(error instanceof GlyphsNotLoadedError)) throw error;
                await fontManager.ensureSparseHydration({
                    glyphNames: error.names,
                    purpose: 'ui'
                });
                return this.font === font ? apply() : null;
            }
        } catch (error) {
            reportRefusedEdit(error);
            return null;
        }
    }

    /** Apply an edit that changes the shape of the selected rule. */
    async editRule(edit: PositioningRuleEdit): Promise<void> {
        this.settle();
        this.dropChange();
        const done = await this.edit(edit);
        if (!done) return;
        if (!done.ruleId) {
            this.selection = { kind: 'none' };
            this.refreshPanel();
            this.gc.render();
            return;
        }
        this.select(
            done.ruleId,
            this.selection.kind === 'rule' ? this.selection.occurrence : 0
        );
    }

    /** The selected rule’s slots, unchanged, ready to be edited. */
    slotSpecs(): PositioningSlotSpec[] {
        return (this.selectedRule?.slots ?? []).map((slot, from) => ({
            from,
            moves: slot.value !== null
        }));
    }

    setSlots(slots: PositioningSlotSpec[]): void {
        const rule = this.selectedRule;
        if (rule)
            void this.editRule({ op: 'setSlots', ruleId: rule.id, slots });
    }

    /** The glyph next to the rule in the text, skipping what it looks past. */
    neighbour(side: 'before' | 'after'): string | null {
        const hit = this.selectedHit;
        const run = hit && this.runOf(hit);
        const rule = this.selectedRule;
        if (!hit || !run || !rule) return null;
        const edge =
            side === 'before'
                ? hit.glyphs[0]
                : hit.glyphs[hit.glyphs.length - 1];
        const step = side === 'before' ? -1 : 1;
        let at = run.indices.indexOf(edge) + step;
        const looksPast = rule.between.kind !== 'stop';
        while (looksPast && this.marks.isMark(this.glyphName(run.indices[at])))
            at += step;
        const name = this.glyphName(run.indices[at]);
        return name && this.font?.findGlyph(name) ? name : null;
    }

    /** The word around the rule in the text, as a rule’s example. */
    useTextAsExample(): void {
        const rule = this.selectedRule;
        const hit = this.selectedHit;
        const textRun = this.gc.textRunEditor;
        if (!rule || !hit || !textRun) return;
        const cluster = textRun.shapedGlyphs[hit.glyphs[0]].cl;
        void this.editRule({
            op: 'setExample',
            ruleId: rule.id,
            example: this.exampleAround(cluster)
        });
    }

    private exampleAround(position: number) {
        const text = this.gc.textRunEditor?.textBuffer ?? '';
        const before = text.slice(0, position).search(/\S+$/);
        const start = before < 0 ? position : before;
        const word = text.slice(start).match(/^\S+/)?.[0] ?? '';
        const manager = this.gc.featuresManager;
        const features = Object.keys(manager?.featureSettings ?? {}).filter(
            (tag) =>
                manager?.featureSettings[tag] &&
                !manager.defaultFeatureSettings[tag]
        );
        return { text: word, features };
    }

    /** Rules that can be started at the caret, most likely first. */
    creationChoices(): CreationChoice[] {
        const textRun = this.gc.textRunEditor;
        const font = this.font;
        if (!textRun || !font) return [];
        const caret = textRun.cursorPosition;
        const { shapedGlyphs } = textRun;
        const runs = collectGlyphRuns(shapedGlyphs, (cluster) =>
            textRun.isPositionRTL(cluster)
        );
        const name = (index: number) => this.glyphName(index);
        const usable = (index: number | undefined): index is number =>
            index !== undefined &&
            !!font.findGlyph(name(index)) &&
            !/^\s$/.test(textRun.textBuffer[shapedGlyphs[index].cl] ?? '');
        const choices: CreationChoice[] = [];
        const { hits } = this;
        const clusters = shapedGlyphs.map((glyph) => glyph.cl);
        const beside = [
            Math.max(...clusters.filter((cluster) => cluster < caret)),
            Math.min(...clusters.filter((cluster) => cluster >= caret))
        ];
        for (const { indices, isRTL } of runs) {
            if (!indices.some((i) => beside.includes(clusters[i]))) continue;
            const bases = indices.filter((i) => !this.marks.isMark(name(i)));
            const add = (
                kind: PositioningRuleKind,
                glyphs: number[],
                mover: number,
                shownFor: number
            ): void => {
                let end = indices.indexOf(glyphs[glyphs.length - 1]) + 1;
                while (
                    end < indices.length &&
                    this.marks.isMark(name(indices[end]))
                )
                    end++;
                choices.push({
                    isRTL,
                    glyphs,
                    roles: slotRoles(
                        glyphs.map((i) => i === mover),
                        kind === 'kerning'
                    ),
                    shown: indices.slice(indices.indexOf(glyphs[0]), end),
                    existing: findSameRule(
                        this.rules.rules,
                        hits,
                        glyphs,
                        glyphs.map((i) => i === mover),
                        kind === 'kerning',
                        (i) => this.marks.isMark(name(i))
                    ),
                    edit: {
                        op: 'create',
                        kind,
                        slots: glyphs.map((i) => ({
                            code: name(i),
                            moves: i === mover
                        })),
                        lookPastMarks: true,
                        example: this.exampleAround(shapedGlyphs[shownFor].cl)
                    }
                });
            };
            // The last base before the caret and the first one after it.
            const after = bases.findIndex((i) => shapedGlyphs[i].cl >= caret);
            const next = after < 0 ? bases.length : after;
            const [prev2, first, second, next2] = [-2, -1, 0, 1].map(
                (by) => bases[next + by] as number | undefined
            );
            if (usable(first) && usable(second)) {
                if (usable(next2))
                    add('kerning', [first, second, next2], first, first);
                else if (usable(prev2))
                    add('kerning', [prev2, first, second], first, first);
            }
            for (const base of [first, second]) {
                if (!usable(base)) continue;
                const place = bases.indexOf(base);
                const following = bases[place + 1];
                const around = [bases[place - 1], base, following].filter(
                    usable
                );
                // A joined letter cannot move without breaking the join.
                if (around.length > 1 && !isJoinedForm(name(base)))
                    add('placement', around, base, base);
                const from = indices.indexOf(base) + 1;
                // One rule per neighbour, first the one across the caret.
                const neighbours = [bases[place - 1], following].filter(usable);
                if (base === first) neighbours.reverse();
                for (const mark of indices.slice(from)) {
                    if (!this.marks.isMark(name(mark))) break;
                    if (!usable(mark)) continue;
                    if (neighbours.length === 0)
                        add('marks', [base, mark], mark, base);
                    for (const neighbour of neighbours)
                        add(
                            'marks',
                            neighbour === following
                                ? [base, mark, neighbour]
                                : [neighbour, base, mark],
                            mark,
                            base
                        );
                }
            }
        }
        return choices;
    }

    choicePicture(choice: CreationChoice): ChoicePicture {
        const textRun = this.gc.textRunEditor!;
        const box = {
            minX: Infinity,
            minY: Infinity,
            maxX: -Infinity,
            maxY: -Infinity
        };
        const glyphs = choice.shown.flatMap((index) => {
            const glyph = textRun.shapedGlyphs[index];
            const outline = textRun.getCachedHbGlyphOutline(glyph.g);
            if (!outline?.bounds) return [];
            const x = textRun._getGlyphPosition(index).xPosition + glyph.dx;
            const y = glyph.dy;
            box.minX = Math.min(box.minX, x + outline.bounds.minX);
            box.maxX = Math.max(box.maxX, x + outline.bounds.maxX);
            box.minY = Math.min(box.minY, y + outline.bounds.minY);
            box.maxY = Math.max(box.maxY, y + outline.bounds.maxY);
            const slot = choice.glyphs.indexOf(index);
            const role = slot < 0 ? null : choice.roles[slot];
            return [{ path: outline.pathData, x, y, role }];
        });
        return { glyphs, box };
    }

    async create(choice: CreationChoice): Promise<void> {
        const { edit, existing } = choice;
        // Rules in separate lookups add up, so one for glyphs that another rule
        // covers goes into that rule’s lookup and applies instead of it.
        const done = await this.edit(
            existing
                ? {
                      op: 'createOverride',
                      ruleId: existing.hit.ruleId,
                      slots: this.slotsAt(existing.hit.glyphs),
                      example: edit.example
                  }
                : edit
        );
        if (done?.ruleId)
            this.openAt({ ruleId: done.ruleId, glyphs: choice.glyphs });
    }

    /** The glyphs in the text for every slot of an existing rule. */
    private slotsAt(glyphs: number[]): { glyph: string; from?: number }[] {
        return glyphs.map((index, from) => ({
            glyph: this.glyphName(index),
            from
        }));
    }

    /** Marks the selected rule ignores where it is shown now. */
    get ignoredMarks(): number[] {
        const hit = this.selectedHit;
        const run = hit && this.runOf(hit);
        if (!hit || !run || this.selectedRule?.readOnlyReason) return [];
        return ignoredGlyphs(run, hit).filter((index) =>
            this.marks.isMark(this.glyphName(index))
        );
    }

    /** The slot of the selected rule a glyph in between comes after. */
    slotBefore(index: number): number {
        const hit = this.selectedHit;
        const run = hit && this.runOf(hit);
        if (!hit || !run) return -1;
        const place = (i: number) => run.indices.indexOf(i);
        return hit.glyphs.filter((i) => place(i) < place(index)).length - 1;
    }

    /**
     * Adds a rule that names one of the marks the selected rule ignores. It
     * applies instead of that rule where the mark is present.
     */
    async nameIgnoredMark(index: number): Promise<void> {
        const hit = this.selectedHit;
        const run = hit && this.runOf(hit);
        const textRun = this.gc.textRunEditor;
        if (!hit || !run || !textRun) return;
        const slots = this.slotsAt(hit.glyphs);
        const place = (i: number) => run.indices.indexOf(i);
        const at = hit.glyphs.findIndex((i) => place(i) > place(index));
        slots.splice(at, 0, { glyph: this.glyphName(index) });
        this.settle();
        this.dropChange();
        const done = await this.edit({
            op: 'createOverride',
            ruleId: hit.ruleId,
            slots,
            example: this.exampleAround(textRun.shapedGlyphs[hit.glyphs[0]].cl)
        });
        if (done?.ruleId)
            this.openAt({ ruleId: done.ruleId, glyphs: hit.glyphs });
    }

    /** Opens a rule at the place in the text where it was found. */
    openAt({
        ruleId,
        glyphs
    }: Pick<PositioningHit, 'ruleId' | 'glyphs'>): void {
        const places = this.hits.filter((hit) => hit.ruleId === ruleId);
        const here = places.findIndex((hit) => hit.glyphs[0] === glyphs[0]);
        this.select(ruleId, Math.max(here, 0));
        this.gc.canvas?.focus({ preventScroll: true });
    }

    showInFeatureCode(): void {
        const rule = this.selectedRule;
        if (!rule) return;
        // The click that asked for this still bubbles to the editor view, which
        // takes the focus; go to Font Info after that.
        setTimeout(() =>
            window.fontInfoManager?.openFeatureCodeLine(
                rule.prefixName !== null
                    ? { type: 'prefix', key: rule.prefixName }
                    : { type: 'feature', key: rule.featureIndex ?? 0 },
                rule.line
            )
        );
    }

    // ── Pointer and keys ─────────────────────────────────────────────────────

    private glyphCentre(index: number): {
        x: number;
        y: number;
        bottom: number;
    } {
        const textRun = this.gc.textRunEditor!;
        const glyph = textRun.shapedGlyphs[index];
        const x = textRun._getGlyphPosition(index).xPosition + glyph.dx;
        const y = (glyph.baselineY ?? 0) + glyph.dy;
        const box = textRun.getCachedHbGlyphOutline(glyph.g)?.bounds;
        return box
            ? {
                  x: x + (box.minX + box.maxX) / 2,
                  y: y + (box.minY + box.maxY) / 2,
                  bottom: y + box.minY
              }
            : { x: x + glyph.ax / 2, y, bottom: y };
    }

    /** Where the space changed by a kerning rule sits: behind its glyph. */
    private gapX(index: number, isRTL: boolean): number {
        const textRun = this.gc.textRunEditor!;
        const left = textRun._getGlyphPosition(index).xPosition;
        return isRTL ? left : left + textRun.shapedGlyphs[index].ax;
    }

    private get isVisible(): boolean {
        return (
            !!this.gc.viewportManager &&
            !!this.gc.textRunEditor &&
            !this.gc.outlineEditor.active &&
            !this.gc.outlineEditor.isPreviewMode
        );
    }

    /** The handle of the selected rule, in font units. */
    getHandle(): PositioningHandle | null {
        const rule = this.selectedRule;
        const hit = this.selectedHit;
        if (!rule || !hit || !this.isVisible || this.lockedReason) return null;
        const index = hit.glyphs[this.selectedSlot];
        const amounts = this.shownAmounts(rule, this.selectedSlot);
        if (index === undefined || !amounts) return null;
        const inverse = 1 / this.gc.viewportManager!.scale;
        if (isKerningRule(rule)) {
            const glyph = this.gc.textRunEditor!.shapedGlyphs[index];
            const x = this.gapX(index, hit.isRTL);
            const y = (glyph.baselineY ?? 0) - 26 * inverse;
            const kern = amounts[2];
            return {
                x,
                y,
                fromX: x + (hit.isRTL ? kern : -kern),
                fromY: y,
                bottom: y,
                kerning: true
            };
        }
        const { x, y, bottom } = this.glyphCentre(index);
        return {
            x,
            y,
            fromX: x - amounts[0],
            fromY: y - amounts[1],
            bottom,
            kerning: false
        };
    }

    /** One bar per rule and moved glyph, stacked where rules meet. */
    private bars(): {
        ruleId: string;
        occurrence: number;
        slot: number;
        x: number;
        y: number;
    }[] {
        if (!this.isVisible) return [];
        const inverse = 1 / this.gc.viewportManager!.scale;
        const seen = new Map<string, number>();
        const stacked = new Map<number, number>();
        return this.hits.flatMap((hit) => {
            const rule = this.rules.rules.find((r) => r.id === hit.ruleId);
            if (!rule) return [];
            const occurrence = seen.get(rule.id) ?? 0;
            seen.set(rule.id, occurrence + 1);
            return movingSlots(rule).map((slot) => {
                const index = hit.glyphs[slot];
                const level = stacked.get(index) ?? 0;
                stacked.set(index, level + 1);
                const drop = (12 + level * (BAR_HEIGHT + 3)) * inverse;
                const base =
                    this.gc.textRunEditor!.shapedGlyphs[index].baselineY ?? 0;
                const centre = this.glyphCentre(index);
                const kerning = isKerningRule(rule);
                return {
                    ruleId: rule.id,
                    occurrence,
                    slot,
                    x: kerning ? this.gapX(index, hit.isRTL) : centre.x,
                    y: kerning
                        ? base - drop
                        : Math.min(centre.bottom, base) - drop
                };
            });
        });
    }

    private canvasPoint(event: MouseEvent): { x: number; y: number } | null {
        const rect = this.gc.canvas?.getBoundingClientRect();
        return rect
            ? { x: event.clientX - rect.left, y: event.clientY - rect.top }
            : null;
    }

    private hitTest(point: { x: number; y: number }) {
        const { scale, panX, panY } = this.gc.viewportManager!;
        const toScreen = (x: number, y: number) => ({
            x: x * scale + panX,
            y: -y * scale + panY
        });
        const handle = this.getHandle();
        if (handle) {
            const at = toScreen(handle.x, handle.y);
            if (Math.hypot(point.x - at.x, point.y - at.y) <= HANDLE_HIT_RADIUS)
                return { kind: 'handle' as const };
        }
        const bar = this.bars().find((candidate) => {
            const at = toScreen(candidate.x, candidate.y);
            return (
                Math.abs(point.x - at.x) <= BAR_WIDTH / 2 + 5 &&
                point.y >= at.y - 4 &&
                point.y <= at.y + BAR_HEIGHT + 5
            );
        });
        if (bar) return { kind: 'bar' as const, bar };
        const textRun = this.gc.textRunEditor!;
        const index = this.ignoredMarks.find((i) => {
            const glyph = textRun.shapedGlyphs[i];
            const box = textRun.getCachedHbGlyphOutline(glyph.g)?.bounds;
            if (!box) return false;
            const x = textRun._getGlyphPosition(i).xPosition + glyph.dx;
            const y = (glyph.baselineY ?? 0) + glyph.dy;
            const from = toScreen(x + box.minX, y + box.maxY);
            const to = toScreen(x + box.maxX, y + box.minY);
            return (
                point.x >= from.x - 3 &&
                point.x <= to.x + 3 &&
                point.y >= from.y - 3 &&
                point.y <= to.y + 3
            );
        });
        return index === undefined
            ? null
            : { kind: 'ignoredMark' as const, index };
    }

    /** True when the click belongs to a rule. */
    onMouseDown(event: MouseEvent): boolean {
        if (!this.isVisible || event.button !== 0) return false;
        const point = this.canvasPoint(event);
        const target = point && this.hitTest(point);
        if (target?.kind === 'handle') {
            const change = this.beginChange();
            if (!change) return true;
            this.interaction = {
                kind: 'dragging',
                change,
                startX: event.clientX,
                startY: event.clientY,
                startValue: change.target
            };
            document.addEventListener('mousemove', this.onDragMove);
            document.addEventListener('mouseup', this.onDragEnd);
            this.gc.render();
            return true;
        }
        if (target?.kind === 'bar') {
            const { ruleId, occurrence, slot } = target.bar;
            this.select(ruleId, occurrence, slot);
            return true;
        }
        if (target?.kind === 'ignoredMark') {
            const at = new DOMRect(event.clientX, event.clientY, 0, 0);
            openIgnoredMarkMenu(this, target.index, () => at);
            return true;
        }
        this.deselect();
        return false;
    }

    private onDragMove = (event: MouseEvent): void => {
        const drag = this.interaction;
        if (drag.kind !== 'dragging') return;
        const { scale } = this.gc.viewportManager!;
        let dx = (event.clientX - drag.startX) / scale;
        let dy = -(event.clientY - drag.startY) / scale;
        if (event.shiftKey) {
            if (Math.abs(dx) >= Math.abs(dy)) dy = 0;
            else dx = 0;
        }
        this.setTarget(drag.change, this.moved(drag.startValue, dx, dy));
    };

    private onDragEnd = (): void => {
        document.removeEventListener('mousemove', this.onDragMove);
        document.removeEventListener('mouseup', this.onDragEnd);
        if (this.interaction.kind !== 'dragging') return;
        this.commit(this.interaction.change);
        this.gc.render();
    };

    get isDragging(): boolean {
        return this.interaction.kind === 'dragging';
    }

    /** Update what the pointer is over; true when that changed. */
    updateHover(event: MouseEvent): boolean {
        const point = this.isVisible ? this.canvasPoint(event) : null;
        const next = (point && this.hitTest(point)?.kind) ?? 'none';
        if (next === this.hovered) return false;
        this.hovered = next;
        return true;
    }

    get cursor(): string | null {
        if (this.gc.outlineEditor.active) return null;
        if (this.isDragging || this.hovered === 'handle')
            return this.selectedRule && isKerningRule(this.selectedRule)
                ? 'ew-resize'
                : 'move';
        return this.hovered === 'none' ? null : 'pointer';
    }

    /** True when the key moved the selected glyph. */
    onKeyDown(event: KeyboardEvent): boolean {
        if (!this.hasSelection) return false;
        if (event.metaKey || event.ctrlKey || event.altKey) return false;
        const size = event.shiftKey ? 10 : 1;
        const direction = {
            ArrowLeft: [-size, 0],
            ArrowRight: [size, 0],
            ArrowUp: [0, size],
            ArrowDown: [0, -size]
        }[event.key];
        if (direction && this.selectedHit) {
            event.preventDefault();
            this.nudge(direction[0], direction[1]);
            return true;
        }
        if (
            direction ||
            event.key.length === 1 ||
            ['Backspace', 'Delete', 'Enter'].includes(event.key)
        )
            this.deselect();
        return false;
    }

    /** True when Escape closed something of ours. */
    onEscape(event: KeyboardEvent): boolean {
        if (!this.hasSelection && this.exampleView.kind === 'closed')
            return false;
        event.preventDefault();
        if (this.interaction.kind === 'asking') this.answerScope('cancel');
        else if (this.hasSelection) this.deselect();
        else this.gc.editorTabs?.closeTemporaryTab();
        return true;
    }

    // ── Drawing ──────────────────────────────────────────────────────────────

    draw(ctx: CanvasRenderingContext2D, palette: RendererThemePalette): void {
        this.scheduleUi();
        if (!this.isVisible || this.rules.rules.length === 0) return;
        const inverse = 1 / this.gc.viewportManager!.scale;
        const handle = this.getHandle();
        const selected = this.selectedHit;
        const rule = this.selectedRule;
        ctx.save();
        if (selected && rule) this.tintRule(ctx, palette, rule, selected);
        ctx.fillStyle = palette.accentMagentaDark;
        for (const bar of this.bars()) {
            const isSelected =
                bar.ruleId === rule?.id &&
                bar.occurrence === this.places.current &&
                bar.slot === this.selectedSlot;
            if (isSelected && handle) continue;
            ctx.beginPath();
            ctx.roundRect(
                bar.x - (BAR_WIDTH / 2) * inverse,
                bar.y - BAR_HEIGHT * inverse,
                BAR_WIDTH * inverse,
                BAR_HEIGHT * inverse,
                2 * inverse
            );
            ctx.fill();
        }
        if (handle && rule) this.drawHandle(ctx, palette, rule, handle);
        ctx.restore();
    }

    /**
     * Tell the glyphs of the selected rule apart: neighbours in the colours of
     * their panel columns, glyphs the rule looks past in the text colour, and
     * the moved glyphs on top in magenta.
     */
    private tintRule(
        ctx: CanvasRenderingContext2D,
        palette: RendererThemePalette,
        rule: PositioningRule,
        hit: PositioningHit
    ): void {
        const textRun = this.gc.textRunEditor!;
        const fill = (index: number, color: string, alpha = 1): void => {
            const glyph = textRun.shapedGlyphs[index];
            const path = textRun.getCachedHbGlyphOutline(glyph.g)?.path2D;
            if (!path) return;
            ctx.save();
            ctx.translate(
                textRun._getGlyphPosition(index).xPosition + glyph.dx,
                (glyph.baselineY ?? 0) + glyph.dy
            );
            ctx.globalAlpha = alpha;
            ctx.fillStyle = color;
            ctx.fill(path);
            ctx.restore();
        };
        const [before, after] = hit.isRTL
            ? [palette.kerningAccentSecond, palette.kerningAccentFirst]
            : [palette.kerningAccentFirst, palette.kerningAccentSecond];
        rolesInRule(rule).forEach((role, at) => {
            if (role !== 'moves')
                fill(hit.glyphs[at], role === 'before' ? before : after, 0.75);
        });
        const run = this.runOf(hit);
        const { GLYPH_NORMAL } = palette.isDark
            ? APP_SETTINGS.OUTLINE_EDITOR.COLORS_DARK
            : APP_SETTINGS.OUTLINE_EDITOR.COLORS_LIGHT;
        if (!run) return;
        for (const index of ignoredGlyphs(run, hit)) fill(index, GLYPH_NORMAL);
        const isMark = (index: number) =>
            this.marks.isMark(this.glyphName(index));
        for (const index of movedGlyphs(rule, hit, run, isMark))
            fill(index, palette.accentMagenta);
    }

    private drawHandle(
        ctx: CanvasRenderingContext2D,
        palette: RendererThemePalette,
        rule: PositioningRule,
        handle: PositioningHandle
    ): void {
        const inverse = 1 / this.gc.viewportManager!.scale;
        const amounts = this.shownAmounts(rule, this.selectedSlot)!;
        const active = this.isDragging || this.hovered === 'handle';
        ctx.strokeStyle = palette.accentMagentaDark;
        ctx.fillStyle = palette.accentMagentaDark;
        ctx.lineWidth = 1.5 * inverse;
        ctx.beginPath();
        ctx.moveTo(handle.fromX, handle.fromY);
        ctx.lineTo(handle.x, handle.y);
        ctx.stroke();
        ctx.beginPath();
        ctx.arc(handle.fromX, handle.fromY, 2.5 * inverse, 0, Math.PI * 2);
        ctx.fill();
        const radius = (handle.kerning ? 6 : 13) * (active ? 1.15 : 1);
        ctx.beginPath();
        ctx.arc(handle.x, handle.y, radius * inverse, 0, Math.PI * 2);
        if (handle.kerning) {
            ctx.fillStyle = active
                ? palette.accentMagentaDark
                : palette.backgroundPrimary;
            ctx.fill();
        }
        ctx.stroke();
        const signed = (value: number) =>
            value > 0 ? `+${value}` : String(value).replace('-', '−');
        ctx.translate(
            handle.x,
            Math.min(
                handle.y - (radius + 16) * inverse,
                handle.bottom - 22 * inverse
            )
        );
        ctx.scale(inverse, -inverse);
        ctx.fillStyle = palette.textPrimary;
        ctx.font = '600 11px sans-serif';
        ctx.textAlign = 'center';
        ctx.fillText(
            handle.kerning
                ? signed(amounts[2])
                : `X ${signed(amounts[0])}  Y ${signed(amounts[1])}`,
            0,
            0
        );
    }

    // ── Panel and list ───────────────────────────────────────────────────────

    /** Fill the property panel for the selected rule; false when there is none. */
    renderPanel(panel: HTMLElement): boolean {
        if (!this.hasSelection || !this.selectedRule) return false;
        renderPositioningPanel(this, panel);
        return true;
    }

    refreshPanel(): void {
        this.gc.updatePropertyPanel();
        if (this.sidebar) renderPositioningSidebar(this, this.sidebar);
    }

    appendSidebar(container: HTMLElement): void {
        this.sidebar = document.createElement('div');
        renderPositioningSidebar(this, this.sidebar);
        container.appendChild(this.sidebar);
    }

    /** Refresh the panel and list when rules or their places changed. */
    private scheduleUi(): void {
        if (this.uiFrame !== null) return;
        this.uiFrame = requestAnimationFrame(() => {
            this.uiFrame = null;
            const signature = JSON.stringify([
                this.rulesMemo?.key,
                this.selection,
                this.station?.id,
                this.hits.map((hit) => [hit.ruleId, hit.glyphs])
            ]);
            if (signature === this.uiSignature) return;
            this.uiSignature = signature;
            const rule = this.selectedRule;
            if (this.selection.kind === 'rule' && !rule)
                this.selection = { kind: 'none' };
            if (this.interaction.kind === 'dragging') return;
            if (rule) this.examples.request(rule);
            this.refreshPanel();
        });
    }
}
