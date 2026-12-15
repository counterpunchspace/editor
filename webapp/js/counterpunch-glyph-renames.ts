/**
 * Plan glyph renames that bring a font onto Counterpunch naming:
 * encoded glyphs take their Glyph Data name, suffixed variants and ligatures
 * follow their parts, and skills add heuristics for legacy names.
 */

import { glyphDataIndex } from './glyph-data';
import { getGlyphRenamePreflightErrors } from './rename-glyphs-preflight';
import { planFeatureAwareSuffixRenames } from './skills/feature-code-reader';
import { skillManager } from './skills/skill-manager';

export interface RenameGlyphInput {
    name: string;
    codepoints: readonly number[] | undefined;
    components: readonly string[];
}

export interface GlyphRenamePlan {
    renames: Map<string, string>;
    skipped: Array<{ name: string; target: string; reason: string }>;
}

const UNI_TOKEN = /^uni([0-9A-Fa-f]{4,6})$/;

function splitSuffix(name: string): { root: string; suffix: string } {
    const dot = name.indexOf('.');
    return dot < 0
        ? { root: name, suffix: '' }
        : { root: name.slice(0, dot), suffix: name.slice(dot) };
}

/** `shadda_kasraTanween-ar` -> tokens `shadda`, `kasraTanween`, script `-ar`. */
function splitScript(root: string): { body: string; script: string } {
    const match = /^(.*?)(-[a-z]{2,4})$/.exec(root);
    return match
        ? { body: match[1]!, script: match[2]! }
        : { body: root, script: '' };
}

/** Name for a ligature token: renamed glyph or uniXXXX, without script tag. */
function tokenName(
    token: string,
    renames: ReadonlyMap<string, string>,
    nameForCodepoint: (codepoint: number) => string | undefined
): string | undefined {
    const renamed = renames.get(token);
    if (renamed) {
        return splitScript(renamed).body;
    }
    const uni = UNI_TOKEN.exec(token);
    if (uni) {
        const target = nameForCodepoint(Number.parseInt(uni[1]!, 16));
        return target ? splitScript(target).body : undefined;
    }
    return undefined;
}

export function planCounterpunchGlyphRenames(
    glyphs: readonly RenameGlyphInput[],
    nameForCodepoint: (codepoint: number) => string | undefined,
    extra: ReadonlyMap<string, string> = new Map(),
    existingNames?: Iterable<string>
): GlyphRenamePlan {
    const candidates = new Map<string, string>();
    for (const glyph of glyphs) {
        if (glyph.codepoints?.length === 1) {
            const target = nameForCodepoint(glyph.codepoints[0]!);
            if (target && target !== glyph.name) {
                candidates.set(glyph.name, target);
            }
        }
    }
    for (const [from, to] of extra) {
        if (from !== to && !candidates.has(from)) {
            candidates.set(from, to);
        }
    }

    // Followers: suffixed variants and ligatures derive from renamed parts.
    for (const glyph of glyphs) {
        if (candidates.has(glyph.name)) {
            continue;
        }
        const { root, suffix } = splitSuffix(glyph.name);
        if (suffix && candidates.has(root)) {
            candidates.set(glyph.name, candidates.get(root)! + suffix);
            continue;
        }
        const { body, script } = splitScript(root);
        const tokens = body.split('_');
        if (tokens.length < 2) {
            continue;
        }
        let changed = false;
        const next = tokens.map((token) => {
            const mapped = tokenName(token, candidates, nameForCodepoint);
            if (mapped && mapped !== token) {
                changed = true;
                return mapped;
            }
            return token;
        });
        if (changed) {
            candidates.set(glyph.name, next.join('_') + script + suffix);
        }
    }

    const existing = existingNames
        ? [...existingNames]
        : glyphs.map((glyph) => glyph.name);
    const renames = new Map(candidates);
    const skipped: GlyphRenamePlan['skipped'] = [];
    while (renames.size > 0) {
        const errors = getGlyphRenamePreflightErrors(renames, existing);
        if (errors.size === 0) {
            break;
        }
        for (const [from, reason] of errors) {
            const to = renames.get(from);
            if (to !== undefined) {
                skipped.push({ name: from, target: to, reason });
                renames.delete(from);
            }
        }
    }
    return { renames, skipped };
}

/** Plan for the open font, including skill suggestions. */
export async function planGlyphRenamesForFont(
    font: NonNullable<typeof window.currentFontModel>
): Promise<GlyphRenamePlan> {
    await glyphDataIndex.ensureReady();
    const glyphs: RenameGlyphInput[] = font.glyphs.map((glyph) => {
        const drawing = (glyph.drawings || []).find(
            (candidate) => !candidate.is_background
        );
        return {
            name: glyph.name,
            codepoints: glyph.codepoints,
            components: (drawing?.components || []).map(
                (component) => component.reference
            )
        };
    });
    const existingNames = font._allKnownGlyphNames?.();
    const nameForCodepoint = (codepoint: number) =>
        glyphDataIndex.getGlyphDataForUnicode([codepoint])?.glyph_name;
    const base = planCounterpunchGlyphRenames(
        glyphs,
        nameForCodepoint,
        new Map(),
        existingNames
    );
    let skillRenames: Record<string, string> = {};
    try {
        skillRenames = await skillManager.renameSuggestions(
            glyphs,
            Object.fromEntries(base.renames)
        );
    } catch {
        // A skill without the optional hook, or Python not ready: editor names only.
    }
    const mergedExtra = new Map<string, string>(Object.entries(skillRenames));
    const glyphNameSet = new Set<string>(
        existingNames ? [...existingNames] : glyphs.map((g) => g.name)
    );
    const encodedGlyphNames = new Set<string>(
        glyphs.filter((g) => (g.codepoints?.length ?? 0) > 0).map((g) => g.name)
    );
    const basePlusSkill = new Map<string, string>([
        ...base.renames,
        ...mergedExtra
    ]);
    const featureRenames = planFeatureAwareSuffixRenames(
        font.features,
        glyphNameSet,
        encodedGlyphNames,
        basePlusSkill
    );
    for (const [from, to] of featureRenames) {
        if (!mergedExtra.has(from)) {
            mergedExtra.set(from, to);
        }
    }
    return planCounterpunchGlyphRenames(
        glyphs,
        nameForCodepoint,
        mergedExtra,
        existingNames
    );
}
