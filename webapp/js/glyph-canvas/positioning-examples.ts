/**
 * Texts that show a contextual positioning rule at work. They are derived from
 * the rule’s own classes and shaped with a font compiled from the current
 * state, so an example is listed only when the rule really applies in it.
 */

import type { GlyphCanvas } from '../glyph-canvas';
import { fontCompilation } from '../font-compilation';
import fontManager from '../font-manager';
import {
    getRustDocRevision,
    runRustPositioningExampleCandidates,
    runRustPositioningExamples,
    type PositioningRule
} from '../rust-doc-store';
import { Logger } from '../logger';
import { collectGlyphRuns, hitsInText, movedGlyphs } from './positioning-hits';
import type { UserspaceLocation } from '../locations';
import type { ShapedGlyph } from './textrun';

const console = new Logger('PositioningExamples');
const REQUEST_DELAY_MS = 350;

export interface ExampleGlyph {
    path: string;
    x: number;
    y: number;
    /** One of the glyphs the rule moves. */
    moved: boolean;
}

export interface PositioningExample {
    text: string;
    width: number;
    glyphs: ExampleGlyph[];
}

export interface FoundExamples {
    examples: PositioningExample[];
    missing: string[];
}

export type ExampleState =
    | { kind: 'idle' }
    | { kind: 'loading'; previous: FoundExamples | null }
    | { kind: 'ready'; found: FoundExamples }
    | { kind: 'failed' };

/** The parts of the HarfBuzz binding used here. */
interface ShaperFont {
    id: number;
    setVariations(location: UserspaceLocation): void;
    glyphToPath(glyph: number): string;
    glyphName(glyph: number): string;
    destroy(): void;
}
interface ShaperBuffer {
    addText(text: string): void;
    guessSegmentProperties(): void;
    json(): ShapedGlyph[];
    destroy(): void;
}
interface Shaper {
    createBlob(bytes: Uint8Array): { destroy(): void };
    createFace(blob: object, index: number): { destroy(): void };
    createFont(face: object): ShaperFont;
    createBuffer(): ShaperBuffer;
    shape(font: ShaperFont, buffer: ShaperBuffer, features?: string): void;
}

export class PositioningExampleFinder {
    private state: ExampleState = { kind: 'idle' };
    private ruleKey = '';
    private stateKey = '';
    private timer: number | null = null;
    private running: Promise<FoundExamples | null> | null = null;
    /** Texts by rule: deriving them is the slow part, and they rarely change. */
    private texts = new Map<string, { texts: string[]; missing: string[] }>();

    constructor(
        private readonly gc: GlyphCanvas,
        private readonly onChange: () => void
    ) {}

    destroy(): void {
        if (this.timer !== null) window.clearTimeout(this.timer);
    }

    get current(): ExampleState {
        return this.state;
    }

    private keyFor(rule: PositioningRule): string {
        const font = fontManager.currentFont?.fontModel;
        return JSON.stringify([
            font?.docHandle,
            font && getRustDocRevision(font.docHandle),
            rule.id,
            this.gc.axesManager?.variationSettings
        ]);
    }

    /** Load a rule’s examples soon; repeated calls for one state do nothing. */
    request(rule: PositioningRule): void {
        const key = this.keyFor(rule);
        if (key === this.stateKey) return;
        this.stateKey = key;
        const sameRule = this.ruleKey === rule.id;
        this.ruleKey = rule.id;
        const previous =
            sameRule && this.state.kind === 'ready'
                ? this.state.found
                : sameRule && this.state.kind === 'loading'
                  ? this.state.previous
                  : null;
        this.state = { kind: 'loading', previous };
        if (this.timer !== null) window.clearTimeout(this.timer);
        this.timer = window.setTimeout(
            () => {
                this.timer = null;
                void this.find(rule);
            },
            sameRule ? REQUEST_DELAY_MS : 0
        );
    }

    /** Find a rule’s examples now. */
    async find(rule: PositioningRule): Promise<FoundExamples | null> {
        if (this.timer !== null) {
            window.clearTimeout(this.timer);
            this.timer = null;
        }
        const key = this.keyFor(rule);
        while (this.running) await this.running;
        if (key === this.stateKey && this.state.kind === 'ready')
            return this.state.found;
        this.stateKey = key;
        this.ruleKey = rule.id;
        this.running = this.load(rule).catch((error: unknown) => {
            console.warn('No examples for', rule.id, error);
            return null;
        });
        const found = await this.running;
        this.running = null;
        if (key === this.stateKey) {
            this.state = found ? { kind: 'ready', found } : { kind: 'failed' };
            this.onChange();
        }
        return found;
    }

    private async load(rule: PositioningRule): Promise<FoundExamples | null> {
        const font = fontManager.currentFont?.fontModel;
        const shaper = this.gc.textRunEditor?.hb as Shaper | null | undefined;
        if (!font || !shaper) return null;
        const own = rule.example?.text ?? '';
        await fontManager.ensureSparseHydration({
            glyphNames: rule.slots
                .flatMap((slot) => slot.glyphs)
                .filter((name) => !font.findGlyph(name)),
            purpose: 'ui'
        });
        const unloaded = Object.fromEntries(
            font
                ._listSparseCatalogGlyphs()
                .map((glyph) => [glyph.name, glyph.codepoints])
        );
        const candidates = runRustPositioningExampleCandidates(
            font.docHandle,
            rule.id,
            unloaded
        );
        const compiled = await fontCompilation.compileCommittedDebugFont(
            fontManager.deriveSubsetGlyphsFromText(candidates + own)
        );
        if (fontManager.currentFont?.fontModel !== font) return null;
        const blob = shaper.createBlob(compiled.result);
        const face = shaper.createFace(blob, 0);
        const shaperFont = shaper.createFont(face);
        try {
            shaperFont.setVariations({
                ...this.gc.axesManager?.variationSettings
            });
            const features = rule.example?.features ?? [];
            const textsKey = JSON.stringify([
                font.docHandle,
                rule.lookup,
                rule.code,
                rule.exceptions,
                rule.between,
                features
            ]);
            let texts = this.texts.get(textsKey);
            if (!texts) {
                const derived = runRustPositioningExamples(
                    font.docHandle,
                    rule.id,
                    shaperFont.id,
                    features,
                    unloaded
                );
                texts = {
                    texts: derived.examples.map((example) => example.text),
                    missing: derived.missing
                };
                this.texts.set(textsKey, texts);
            }
            const examples = [...new Set([own, ...texts.texts])].flatMap(
                (text) => {
                    const example =
                        text &&
                        this.draw(shaper, shaperFont, rule, text, features);
                    return example ? [example] : [];
                }
            );
            return { examples, missing: texts.missing };
        } finally {
            shaperFont.destroy();
            face.destroy();
            blob.destroy();
        }
    }

    /** Outlines of `text`, or `null` when the rule does not apply in it. */
    private draw(
        shaper: Shaper,
        font: ShaperFont,
        rule: PositioningRule,
        text: string,
        features: string[]
    ): PositioningExample | null {
        const buffer = shaper.createBuffer();
        buffer.addText(text);
        buffer.guessSegmentProperties();
        shaper.shape(font, buffer, features.join(',') || undefined);
        const shaped = buffer.json();
        buffer.destroy();
        const isRTL =
            shaped.length > 1 && shaped[0].cl > shaped[shaped.length - 1].cl;
        const [run] = collectGlyphRuns(shaped, () => isRTL);
        if (!run) return null;
        const names = run.indices.map((i) => font.glyphName(shaped[i].g));
        const hits =
            fontManager.currentFont?.fontModel
                ?.matchPositioningRules([names])
                .filter((hit) => hit.ruleId === rule.id) ?? [];
        if (hits.length === 0) return null;
        const model = fontManager.currentFont?.fontModel;
        const isMark = (index: number) =>
            model?.findGlyph(font.glyphName(shaped[index].g))?.category ===
            'Mark';
        const moved = new Set(
            hitsInText([run], hits).flatMap((hit) =>
                movedGlyphs(rule, hit, run, isMark)
            )
        );
        let pen = 0;
        const glyphs = shaped.map((glyph, index) => {
            const placed = {
                path: font.glyphToPath(glyph.g) || '',
                x: pen + glyph.dx,
                y: glyph.dy,
                moved: moved.has(index)
            };
            pen += glyph.ax;
            return placed;
        });
        return { text, width: pen, glyphs };
    }
}
