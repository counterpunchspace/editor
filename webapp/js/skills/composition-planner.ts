/**
 * Plan glyph creation and ccmp membership from composition recipes.
 * Recipes run only while adding glyphs. Converting glyphs that already
 * exist reads their components and feature rules, even when those differ
 * from the recipe.
 */

const CONN_NAME = /^(?<source>.+)\.conn-(?<id>[A-Za-z0-9]+)-(?<step>[0-9]+)$/;
export interface ConnName {
    source: string;
    id: string;
    step: number;
}
export function parseConnName(name: string): ConnName | null {
    const m = CONN_NAME.exec(name)?.groups;
    return m?.source && m.id && m.step
        ? { source: m.source, id: m.id, step: Number(m.step) }
        : null;
}
export const connectionTarget = (
    source: string,
    id: string,
    step: number
): string => `${source}.conn-${id}-${step}`;

export type CompositionOutput = 'materialized' | 'ccmp' | 'none';

export interface GlyphRecord {
    codepoint?: number;
    glyph_name: string;
    general_category: string;
    category?: string;
}

export interface RecipeComponent {
    codepoint?: number;
    name?: string;
    role: 'base' | 'mark';
}

export interface CompositionRecipe {
    components?: RecipeComponent[];
    source: string;
    positions?: Record<string, string[]>;
    decompose?: string[];
    category?: string;
    /** Id of the skill that wrote the recipe. */
    skill?: string;
}

export interface AnchorPositionRequest {
    glyph_name: string;
    station_id: string;
    names: string[];
    role: string;
    band: string | null;
    metrics: Record<string, number>;
    width: number;
    bbox: [number, number, number, number] | null;
}

export interface CompositionProvider {
    recipe(codepoint: number): Promise<CompositionRecipe | null>;
    anchors(codepoint: number, skillId?: string): Promise<string[]>;
    anchorPositions(requests: AnchorPositionRequest[]): Promise<
        Array<{
            glyph_name: string;
            station_id: string;
            positions: Record<string, [number, number]>;
        }>
    >;
    glyphNameForCodepoint(codepoint: number): string | undefined;
    categoryForCodepoint(codepoint: number): string;
    recipeForName?(name: string): Promise<{
        positions?: Record<string, string[]>;
        components?: string[];
        category?: string;
    } | null>;
    anchorsFor?(token: string): Promise<string[]>;
    drawings?(names: readonly string[]): Promise<Record<string, GlyphDrawing>>;
}

export interface GlyphDrawing {
    upm: number;
    width: number;
    paths: Array<{
        closed: boolean;
        nodes: Array<{
            x: number;
            y: number;
            nodetype: string;
            smooth?: boolean;
        }>;
    }>;
    anchors: Array<{ name: string; x: number; y: number }>;
}

export interface PlannedAnchor {
    stationId: string;
    name: string;
    x: number;
    y: number;
}

export interface PlannedGlyph {
    name: string;
    codepoints: number[];
    category: string;
    anchors: PlannedAnchor[];
    width?: number;
    drawing?: GlyphDrawing;
}

export interface CompositionPlan {
    create: PlannedGlyph[];
    composites: Array<{ name: string; components: string[] }>;
    clearShells: string[];
    ccmpAdd: string[];
    ccmpRemove: string[];
    /** Component lists for glyphs newly added to ccmp. Existing lines keep their own. */
    ccmpComponents: Record<string, string[]>;
    supportingCount: number;
    skipped: string[];
    deletes: string[];
    kept: string[];
    arabicAdd: Record<string, Record<string, string[]>>;
    arabicRemove: string[];
}

export interface PlanFont {
    glyphNameForCodepoint(codepoint: number): string | undefined;
    hasGlyph(name: string): boolean;
    stations: Array<{ id: string; metrics: Record<string, number> }>;
    glyphNames?(): readonly string[];
    composition?(name: string): readonly string[];
}

export interface CompositionPlanHostSource {
    upm?: number;
    stations?: ReadonlyArray<{
        id: string;
        metrics?: {
            XHeight?: number;
            CapHeight?: number;
            Ascender?: number;
            Descender?: number;
            ItalicAngle?: number;
        };
    }>;
    glyphs?: ReadonlyArray<{ name: string }>;
    findGlyph(name: string): unknown;
    _hasKnownGlyphName?(name: string): boolean;
    _allKnownGlyphNames?(): Iterable<string>;
}

export function createCompositionPlanHost(
    font: CompositionPlanHostSource,
    glyphNameForCodepoint: (codepoint: number) => string | undefined,
    composition?: (name: string) => readonly string[]
): PlanFont {
    const host: PlanFont = {
        glyphNameForCodepoint,
        hasGlyph: (name) =>
            Boolean(
                font._hasKnownGlyphName
                    ? font._hasKnownGlyphName(name)
                    : font.findGlyph(name)
            ),
        stations: (font.stations || []).map((station) => ({
            id: station.id,
            metrics: {
                xheight: station.metrics?.XHeight ?? 500,
                capheight: station.metrics?.CapHeight ?? 700,
                ascender: station.metrics?.Ascender ?? 800,
                descender: station.metrics?.Descender ?? -200,
                upm: font.upm ?? 1000,
                italic_angle: station.metrics?.ItalicAngle ?? 0
            }
        })),
        glyphNames: () =>
            font._allKnownGlyphNames
                ? [...font._allKnownGlyphNames()]
                : (font.glyphs || []).map((glyph) => glyph.name)
    };
    if (composition) host.composition = composition;
    return host;
}

export function compositionOutputSetting(value: unknown): CompositionOutput {
    if (value === 'materialized' || value === 'none') {
        return value;
    }
    return 'ccmp';
}

/** Replace each component with `{name}.{position}` when that glyph exists. */
export function expandFormSequence(
    components: readonly string[],
    position: string,
    hasGlyph: (name: string) => boolean
): string[] {
    return components.map((name) => {
        const form = `${name}.${position}`;
        return hasGlyph(form) ? form : name;
    });
}

export async function planGlyphAdditions(
    records: readonly GlyphRecord[],
    output: CompositionOutput,
    font: PlanFont,
    provider: CompositionProvider,
    managedInputs: readonly string[]
): Promise<CompositionPlan> {
    const plan = await planRecords(
        records,
        output,
        font,
        provider,
        managedInputs,
        false
    );
    if (output !== 'none') {
        expandConnectionGlyphs(records, output, font, plan);
    }
    return plan;
}

function createEmptyCompositionPlan(): CompositionPlan {
    return {
        create: [],
        composites: [],
        clearShells: [],
        ccmpAdd: [],
        ccmpRemove: [],
        ccmpComponents: {},
        supportingCount: 0,
        skipped: [],
        deletes: [],
        kept: [],
        arabicAdd: {},
        arabicRemove: []
    };
}

/** Convert glyphs that already have components, without consulting a recipe. */
export function planExistingConversion(
    items: ReadonlyArray<{ name: string; components: string[] }>,
    output: CompositionOutput
): CompositionPlan {
    const plan = createEmptyCompositionPlan();
    for (const item of items) {
        if (!item.components.length) {
            plan.skipped.push(item.name);
            continue;
        }
        const components = [...item.components];
        if (output === 'ccmp') {
            plan.ccmpAdd.push(item.name);
            plan.clearShells.push(item.name);
            plan.ccmpComponents[item.name] = components;
        } else {
            plan.composites.push({ name: item.name, components });
            plan.ccmpRemove.push(item.name);
        }
    }
    return plan;
}

async function planRecords(
    records: readonly GlyphRecord[],
    output: CompositionOutput,
    font: PlanFont,
    provider: CompositionProvider,
    managed: readonly string[],
    clearExistingShells: boolean
): Promise<CompositionPlan> {
    const plan = createEmptyCompositionPlan();
    const creating = new Set<string>();
    const anchorRequests: AnchorPositionRequest[] = [];

    function ensureGlyph(record: GlyphRecord, requested: boolean) {
        if (
            font.hasGlyph(record.glyph_name) ||
            creating.has(record.glyph_name)
        ) {
            return;
        }
        creating.add(record.glyph_name);
        const category =
            record.category ||
            (record.general_category.startsWith('M') ? 'Mark' : 'Base');
        plan.create.push({
            name: record.glyph_name,
            codepoints: record.codepoint == null ? [] : [record.codepoint],
            category,
            anchors: [],
            width: category === 'Mark' ? 0 : undefined
        });
        if (!requested) {
            plan.supportingCount += 1;
        }
    }

    if (output === 'none') {
        for (const record of records) {
            if (!font.hasGlyph(record.glyph_name)) {
                ensureGlyph(record, true);
            }
        }
        return plan;
    }

    const resolved = new Map<string, string>();

    function remember(token: string, name: string): string {
        resolved.set(token, name);
        return name;
    }

    async function ensureToken(
        token: string,
        requested: boolean
    ): Promise<string | null> {
        const known = resolved.get(token);
        if (known) {
            return known;
        }
        const suffix = token.endsWith('.init')
            ? '.init'
            : token.endsWith('.medi')
              ? '.medi'
              : token.endsWith('.fina')
                ? '.fina'
                : '';
        if (token.startsWith('uni')) {
            const root = token.slice(
                0,
                token.indexOf('.') > 0 ? token.indexOf('.') : token.length
            );
            const codepoint = Number.parseInt(root.slice(3), 16);
            if (suffix) {
                const rootName = await ensureToken(root, false);
                if (!rootName) {
                    return null;
                }
                const name = rootName + suffix;
                if (!font.hasGlyph(name)) {
                    ensureGlyph(
                        {
                            glyph_name: name,
                            general_category: 'Lo',
                            category: 'Base'
                        },
                        requested
                    );
                    const anchorNames =
                        (await provider.anchorsFor?.(token)) || [];
                    queueAnchors(anchorRequests, font, name, anchorNames, 'Lo');
                }
                return remember(token, name);
            }
            const name =
                font.glyphNameForCodepoint(codepoint) ||
                provider.glyphNameForCodepoint(codepoint);
            if (!name) {
                return null;
            }
            remember(token, name);
            const category = provider.categoryForCodepoint(codepoint);
            ensureGlyph(
                { codepoint, glyph_name: name, general_category: category },
                requested
            );
            if (!font.hasGlyph(name)) {
                const anchorNames =
                    (await provider.anchorsFor?.(token)) ||
                    (await provider.anchors(codepoint));
                queueAnchors(anchorRequests, font, name, anchorNames, category);
            }
            const rootRecipe = await provider.recipe(codepoint);
            if (rootRecipe?.positions) {
                for (const sequence of Object.values(rootRecipe.positions)) {
                    if (sequence.length === 1 && sequence[0] !== token) {
                        await ensureToken(sequence[0], false);
                    }
                }
            }
            return name;
        }
        remember(token, token);
        const entry = await provider.recipeForName?.(token);
        const category = entry?.category || 'Mark';
        ensureGlyph(
            {
                glyph_name: token,
                general_category: category === 'Mark' ? 'Mn' : 'Lo',
                category
            },
            requested
        );
        if (!font.hasGlyph(token)) {
            const anchorNames = (await provider.anchorsFor?.(token)) || [];
            queueAnchors(
                anchorRequests,
                font,
                token,
                anchorNames,
                category === 'Mark' ? 'Mn' : 'Lo'
            );
        }
        for (const sequence of Object.values(entry?.positions || {})) {
            for (const nested of sequence) {
                await ensureToken(nested, false);
            }
        }
        if (entry?.components) {
            for (const nested of entry.components) {
                await ensureToken(nested, false);
            }
        }
        return token;
    }

    for (const record of records) {
        if (record.codepoint == null) {
            const name = await ensureToken(record.glyph_name, true);
            const entry = await provider.recipeForName?.(record.glyph_name);
            if (name && entry?.components?.length) {
                const components: string[] = [];
                for (const token of entry.components) {
                    const component = await ensureToken(token, false);
                    if (!component) {
                        components.length = 0;
                        break;
                    }
                    components.push(component);
                }
                if (components.length) {
                    plan.composites.push({ name, components });
                }
            }
            continue;
        }
        const recipe = await provider.recipe(record.codepoint);
        if (recipe?.positions) {
            const letter = await ensureToken(uniToken(record.codepoint), true);
            if (!letter) {
                plan.skipped.push(record.glyph_name);
                continue;
            }
            const positions: Record<string, string[]> = {};
            let failed = false;
            for (const [position, sequence] of Object.entries(
                recipe.positions
            )) {
                const names: string[] = [];
                for (const token of sequence) {
                    const resolvedName = await ensureToken(token, false);
                    if (!resolvedName) {
                        failed = true;
                        break;
                    }
                    names.push(resolvedName);
                }
                if (failed) {
                    break;
                }
                positions[position] = names;
            }
            if (failed) {
                plan.skipped.push(record.glyph_name);
                continue;
            }
            const isol = positions.isol || [letter];
            if (output === 'ccmp') {
                if (recipe.decompose?.length) {
                    const decomposed: string[] = [];
                    for (const token of recipe.decompose) {
                        const name = await ensureToken(token, false);
                        if (name) {
                            decomposed.push(name);
                        }
                    }
                    plan.ccmpAdd.push(letter);
                    plan.ccmpComponents[letter] = decomposed;
                    if (clearExistingShells && font.hasGlyph(letter)) {
                        plan.clearShells.push(letter);
                    }
                } else if (isol.join(' ') !== letter) {
                    plan.arabicAdd[letter] = positions;
                    if (clearExistingShells && font.hasGlyph(letter)) {
                        plan.clearShells.push(letter);
                    }
                }
            } else if (isol.join(' ') !== letter) {
                plan.composites.push({ name: letter, components: isol });
                for (const [position, names] of Object.entries(positions)) {
                    if (position === 'isol' || names.length < 2) {
                        continue;
                    }
                    const positional = `${letter}.${position}`;
                    ensureGlyph(
                        {
                            glyph_name: positional,
                            general_category: 'Lo',
                            category: 'Base'
                        },
                        false
                    );
                    plan.composites.push({
                        name: positional,
                        components: names
                    });
                }
                if (managed.includes(letter)) {
                    plan.ccmpRemove.push(letter);
                    plan.arabicRemove.push(letter);
                }
            }
            continue;
        }
        if (!recipe) {
            if (!font.hasGlyph(record.glyph_name)) {
                ensureGlyph(record, true);
            }
            plan.skipped.push(record.glyph_name);
            continue;
        }
        const componentNames: string[] = [];
        for (const component of recipe.components || []) {
            if (component.codepoint == null) {
                plan.skipped.push(record.glyph_name);
                componentNames.length = 0;
                break;
            }
            const codepoint = component.codepoint;
            const name =
                font.glyphNameForCodepoint(codepoint) ||
                provider.glyphNameForCodepoint(codepoint);
            if (!name) {
                plan.skipped.push(record.glyph_name);
                componentNames.length = 0;
                break;
            }
            componentNames.push(name);
            const componentRecord: GlyphRecord = {
                codepoint,
                glyph_name: name,
                general_category: provider.categoryForCodepoint(codepoint)
            };
            ensureGlyph(componentRecord, false);
            if (!font.hasGlyph(name)) {
                // A mark is Inherited, so it asks the skill that built the letter.
                const names = await provider.anchors(codepoint, recipe.skill);
                queueAnchors(
                    anchorRequests,
                    font,
                    name,
                    names,
                    componentRecord.general_category
                );
            }
        }
        if (!componentNames.length) {
            continue;
        }
        ensureGlyph(record, true);
        const managedNow = managed.includes(record.glyph_name);
        if (output === 'ccmp') {
            plan.ccmpAdd.push(record.glyph_name);
            plan.ccmpComponents[record.glyph_name] = componentNames;
            if (clearExistingShells && font.hasGlyph(record.glyph_name)) {
                plan.clearShells.push(record.glyph_name);
            }
        } else {
            plan.composites.push({
                name: record.glyph_name,
                components: componentNames
            });
            if (managedNow) {
                plan.ccmpRemove.push(record.glyph_name);
            }
        }
    }
    if (provider.drawings && plan.create.length) {
        const drawings = await provider.drawings(
            plan.create.map((glyph) => glyph.name)
        );
        for (const glyph of plan.create) {
            const drawing = drawings[glyph.name];
            if (!drawing) {
                continue;
            }
            glyph.drawing = drawing;
            glyph.anchors = [];
        }
    }
    if (anchorRequests.length) {
        const positioned = await provider.anchorPositions(anchorRequests);
        for (const row of positioned) {
            const glyph = plan.create.find(
                (item) => item.name === row.glyph_name
            );
            if (!glyph || glyph.drawing) {
                continue;
            }
            for (const [name, point] of Object.entries(row.positions)) {
                glyph.anchors.push({
                    stationId: row.station_id,
                    name,
                    x: point[0],
                    y: point[1]
                });
            }
        }
    }
    return plan;
}

function queueAnchors(
    requests: AnchorPositionRequest[],
    font: PlanFont,
    glyphName: string,
    names: string[],
    category: string
): void {
    if (!names.length) {
        return;
    }
    const role = category.startsWith('M')
        ? 'mark'
        : category === 'Ll'
          ? 'lower'
          : 'upper';
    const attaching = names.find((name) => name.startsWith('_'));
    const band =
        role !== 'mark'
            ? null
            : attaching === '_bottom' || attaching === '_ogonek'
              ? 'below'
              : attaching === '_center'
                ? 'overlay'
                : 'above';
    for (const station of font.stations) {
        requests.push({
            glyph_name: glyphName,
            station_id: station.id,
            names,
            role,
            band,
            metrics: station.metrics,
            width: 500,
            bbox: null
        });
    }
}

function expandConnectionGlyphs(
    records: readonly GlyphRecord[],
    output: CompositionOutput,
    font: PlanFont,
    plan: CompositionPlan
): void {
    if (!font.glyphNames || !font.composition) {
        return;
    }
    const creating = new Set(plan.create.map((glyph) => glyph.name));
    for (const record of records) {
        const seed = parseConnName(record.glyph_name);
        if (!seed) {
            continue;
        }
        const target = connectionTarget(seed.source, seed.id, seed.step);
        for (const name of font.glyphNames()) {
            if (parseConnName(name) || name === seed.source) {
                continue;
            }
            const sequence = font.composition(name);
            if (!sequence.length || sequence[0] !== seed.source) {
                continue;
            }
            const derived = connectionTarget(name, seed.id, seed.step);
            if (font.hasGlyph(derived) || creating.has(derived)) {
                continue;
            }
            creating.add(derived);
            const components = [target, ...sequence.slice(1)];
            plan.create.push({
                name: derived,
                codepoints: [],
                category: 'Base',
                anchors: []
            });
            plan.supportingCount += 1;
            if (output === 'ccmp') {
                plan.ccmpAdd.push(derived);
                plan.ccmpComponents[derived] = components;
                plan.clearShells.push(derived);
            } else {
                plan.composites.push({ name: derived, components });
            }
        }
    }
}

export interface ArabicConversionFamily {
    name: string;
    sequences: Record<string, string[]>;
    chain: boolean;
    pinned: string[];
    missing: string | null;
    /** Existing `.init` / `.medi` / `.fina` glyphs of this character, selected or not. */
    members?: string[];
    /** Existing `.conn-<id>-<step>` glyphs whose source belongs to this character. */
    conn?: Array<{ name: string; components: string[] }>;
}

export function planArabicConversion(
    families: readonly ArabicConversionFamily[],
    output: CompositionOutput
): CompositionPlan {
    const plan = createEmptyCompositionPlan();
    for (const family of families) {
        if (family.missing) {
            plan.skipped.push(family.name);
            continue;
        }
        const isol = family.sequences.isol || [];
        if (output === 'ccmp') {
            if (family.chain && isol.length) {
                plan.ccmpAdd.push(family.name);
                plan.ccmpComponents[family.name] = isol;
            } else {
                plan.arabicAdd[family.name] = family.sequences;
            }
            plan.clearShells.push(family.name);
            for (const positional of formMembers(family)) {
                if (family.pinned.includes(positional)) {
                    plan.kept.push(positional);
                } else {
                    plan.deletes.push(positional);
                }
            }
        } else {
            if (isol.length && isol.join(' ') !== family.name) {
                plan.composites.push({ name: family.name, components: isol });
            }
            for (const [position, sequence] of Object.entries(
                family.sequences
            )) {
                if (
                    position === 'isol' ||
                    !sequence.length ||
                    (sequence.length === 1 && sequence[0] === family.name)
                ) {
                    continue;
                }
                const positional = `${family.name}.${position}`;
                plan.create.push({
                    name: positional,
                    codepoints: [],
                    category: 'Base',
                    anchors: []
                });
                plan.composites.push({
                    name: positional,
                    components: sequence
                });
            }
            plan.ccmpRemove.push(family.name);
            plan.arabicRemove.push(family.name);
        }
        for (const conn of family.conn || []) {
            if (!conn.components.length) {
                continue;
            }
            if (output === 'ccmp') {
                plan.ccmpAdd.push(conn.name);
                plan.ccmpComponents[conn.name] = conn.components;
                plan.clearShells.push(conn.name);
            } else {
                plan.composites.push({
                    name: conn.name,
                    components: conn.components
                });
                plan.ccmpRemove.push(conn.name);
            }
        }
    }
    return plan;
}

function formMembers(family: ArabicConversionFamily): string[] {
    if (family.members) {
        return family.members;
    }
    return (['init', 'medi', 'fina'] as const)
        .filter((position) => (family.sequences[position] || []).length > 0)
        .map((position) => `${family.name}.${position}`);
}

function uniToken(codepoint: number): string {
    return `uni${codepoint.toString(16).toUpperCase().padStart(4, '0')}`;
}
