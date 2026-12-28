/**
 * Where contextual positioning rules act in the shaped text, and what moves
 * with a glyph they move. No DOM and no model access: the callers pass in what
 * these functions need.
 */

import type {
    PositioningAmount,
    PositioningAmounts,
    PositioningRule,
    PositioningRuleHit,
    PositioningRules
} from '../rust-doc-store';
import type { ShapedGlyph } from './textrun';

/** A stretch of text shaped in one direction, as glyph indices in logical order. */
export interface GlyphRun {
    isRTL: boolean;
    /** Indices into the shaped (visual order) glyphs. */
    indices: number[];
}

/** One place in the text where a rule applies. */
export interface PositioningHit {
    ruleId: string;
    isRTL: boolean;
    /** Index into the shaped glyphs, per slot of the rule. */
    glyphs: number[];
}

/** How far one glyph is displaced from where it would be without a change. */
export interface GlyphShift {
    index: number;
    dx: number;
    dy: number;
    ax: number;
}

export const NO_AMOUNTS: PositioningAmounts<number> = [0, 0, 0, 0];

/**
 * Split the shaped text into runs a font’s rules can see: a rule never looks
 * across a line, a change of direction, or a `/glyphname` token.
 */
export function collectGlyphRuns(
    glyphs: readonly ShapedGlyph[],
    isRTL: (cluster: number) => boolean
): GlyphRun[] {
    const runs: GlyphRun[] = [];
    let line = -1;
    let open: GlyphRun | null = null;
    glyphs.forEach((glyph, index) => {
        if (glyph.explicitGlyphName) {
            open = null;
            return;
        }
        const rtl = isRTL(glyph.cl);
        const glyphLine = glyph.lineIndex ?? 0;
        if (!open || open.isRTL !== rtl || line !== glyphLine) {
            open = { isRTL: rtl, indices: [] };
            runs.push(open);
            line = glyphLine;
        }
        open.indices.push(index);
    });
    for (const run of runs) if (run.isRTL) run.indices.reverse();
    return runs;
}

/** Turn matches in runs into matches in the shaped text. */
export function hitsInText(
    runs: readonly GlyphRun[],
    hits: readonly PositioningRuleHit[]
): PositioningHit[] {
    return hits.map((hit) => ({
        ruleId: hit.ruleId,
        isRTL: runs[hit.run].isRTL,
        glyphs: hit.glyphs.map((at) => runs[hit.run].indices[at])
    }));
}

/** Glyphs between those a rule names, which the rule looks past. */
export function ignoredGlyphs(run: GlyphRun, hit: PositioningHit): number[] {
    const places = hit.glyphs.map((index) => run.indices.indexOf(index));
    return run.indices
        .slice(Math.min(...places), Math.max(...places) + 1)
        .filter((index) => !hit.glyphs.includes(index));
}

/** The value of one amount at a station, or `null` when it is an expression. */
export function amountAt(
    amount: PositioningAmount,
    numbers: PositioningRules['numbers'],
    stationId: string
): number | null {
    if (amount.kind === 'literal') return amount.value;
    if (amount.kind === 'number') return numbers[amount.name]?.[stationId] ?? 0;
    return null;
}

export function amountsAt(
    rule: PositioningRule,
    slot: number,
    numbers: PositioningRules['numbers'],
    stationId: string
): PositioningAmounts<number> | null {
    const value = rule.slots[slot]?.value;
    if (!value) return null;
    const out = value.amounts.map((amount) =>
        amountAt(amount, numbers, stationId)
    );
    return out.includes(null) ? null : (out as PositioningAmounts<number>);
}

/** Slots of a rule that carry a value, in slot order. */
export function movingSlots(rule: PositioningRule): number[] {
    return rule.slots.flatMap((slot, index) => (slot.value ? [index] : []));
}

/**
 * Whether a rule changes spacing (kerning) rather than moving glyphs by
 * themselves. Both can stand in `kern`; only kerning changes an advance.
 */
export function isKerningRule(rule: PositioningRule): boolean {
    if (rule.featureTag !== 'kern' && rule.featureTag !== 'dist') return false;
    const values = rule.slots.flatMap((slot) => slot.value ?? []);
    return (
        values.length === 0 ||
        values.some(({ advanceOnly, amounts: [, , advance] }) => {
            const isZero = advance.kind === 'literal' && advance.value === 0;
            return advanceOnly || !isZero;
        })
    );
}

export type SlotRole = 'before' | 'moves' | 'after';

/**
 * What the user sees each slot do. A kerning amount belongs to the glyph before
 * the space, but the glyph behind the space is the one that moves.
 */
export function slotRoles(
    withValue: readonly boolean[],
    isKerning: boolean
): SlotRole[] {
    const moves = withValue.map((value, at) =>
        isKerning ? !!withValue[at - 1] : value
    );
    const first = moves.indexOf(true);
    return moves.map((moving, at) =>
        moving ? 'moves' : first < 0 || at < first ? 'before' : 'after'
    );
}

export function rolesInRule(rule: PositioningRule): SlotRole[] {
    return slotRoles(
        rule.slots.map((slot) => slot.value !== null),
        isKerningRule(rule)
    );
}

/** The glyphs a rule visibly moves, as indices into the shaped glyphs. */
export function movedGlyphs(
    rule: PositioningRule,
    hit: PositioningHit,
    run: GlyphRun,
    isMark: (index: number) => boolean
): number[] {
    if (!isKerningRule(rule))
        return movingSlots(rule).map((slot) => hit.glyphs[slot]);
    return movingSlots(rule).flatMap((slot) => {
        const named = hit.glyphs[slot + 1];
        if (named !== undefined) return [named];
        // The rule ends before the space: the next letter moves.
        const at = run.indices.indexOf(hit.glyphs[slot]);
        const next = run.indices.slice(at + 1).find((i) => !isMark(i));
        return next === undefined ? [] : [next];
    });
}

/** A rule that already does what a new rule would do. */
export interface ExistingRule {
    hit: PositioningHit;
    /** It names these glyphs only, not more through classes or lists. */
    isIdentical: boolean;
}

/**
 * The rule that already does what a new rule on `glyphs` would do. It may name
 * marks between them as well, which a new rule would ignore.
 */
export function findSameRule(
    rules: PositioningRule[],
    hits: PositioningHit[],
    glyphs: number[],
    moves: boolean[],
    isKerning: boolean,
    isMark: (index: number) => boolean
): ExistingRule | null {
    const found = hits.flatMap((hit) => {
        const rule = rules.find(({ id }) => id === hit.ruleId);
        const isSame =
            !!rule &&
            isKerningRule(rule) === isKerning &&
            glyphs.every((index) => hit.glyphs.includes(index)) &&
            rule.slots.every((slot, i) => {
                const at = glyphs.indexOf(hit.glyphs[i]);
                const isMoved = slot.value !== null;
                return at < 0
                    ? !isMoved && isMark(hit.glyphs[i])
                    : isMoved === moves[at];
            });
        if (!isSame) return [];
        const isIdentical = rule.slots.every(
            (slot) => slot.glyphs.length === 1
        );
        return [{ hit, isIdentical }];
    });
    return found.find((rule) => rule.isIdentical) ?? found[0] ?? null;
}

/** Feature code with kerning groups by their own names, as shown to the user. */
export function withGroupNames(
    code: string,
    kerningGroups: PositioningRules['kerningGroups']
): string {
    return code.replace(/@[\w.-]+/g, (token) => {
        const group = kerningGroups[token.slice(1)];
        return group ? `@${group.name}` : token;
    });
}

export interface MarkLookup {
    isMark(name: string): boolean;
    anchors(name: string): readonly string[];
}

/**
 * Every glyph that moves when `amounts` are added to the glyph at `index`:
 * the glyph itself, and the marks attached to it.
 */
export function shiftsFor(
    run: GlyphRun,
    index: number,
    amounts: PositioningAmounts<number>,
    names: readonly string[],
    marks: MarkLookup
): GlyphShift[] {
    const [dx, dy, ax] = amounts;
    const shifts: GlyphShift[] = [{ index, dx, dy, ax }];
    const at = run.indices.indexOf(index);
    if (at < 0) return shifts;
    const moverIsMark = marks.isMark(names[index]);
    const moved = new Set([index]);
    // Marks met so far, nearest last; a mark sits on the nearest one before it
    // that has the matching anchor, or else on the base.
    const seen: number[] = moverIsMark ? [index] : [];
    for (const next of run.indices.slice(at + 1)) {
        const name = names[next];
        if (!marks.isMark(name)) break;
        const wanted = marks
            .anchors(name)
            .filter((anchor) => anchor.startsWith('_'))
            .map((anchor) => anchor.slice(1));
        const parent = [...seen]
            .reverse()
            .find((mark) =>
                marks
                    .anchors(names[mark])
                    .some((anchor) => wanted.includes(anchor))
            );
        const follows = parent !== undefined ? moved.has(parent) : !moverIsMark;
        if (follows) {
            moved.add(next);
            // A mark is placed from the pen position after its base, so in
            // left-to-right text the base’s wider advance is taken back.
            const back = !moverIsMark && !run.isRTL ? ax : 0;
            shifts.push({ index: next, dx: dx - back, dy, ax: 0 });
        }
        seen.push(next);
    }
    return shifts;
}

/** A change of spacing in reading direction, as OpenType amounts. */
export function kerningAmounts(
    value: number,
    isRTL: boolean
): PositioningAmounts<number> {
    return isRTL ? [value, 0, value, 0] : [0, 0, value, 0];
}
