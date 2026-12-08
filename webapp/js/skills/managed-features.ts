/** Find and replace generator-owned OpenType feature blocks. */

export const GENERATOR_KEY = 'com.counterpunch.generator';

export interface GeneratorStamp {
    generator: string;
    version: string;
    block: string;
    capability: string;
}

export interface GeneratedClass {
    name: string;
    code: string;
    block: string;
}

export interface GeneratedBlock {
    block: string;
    tag: string;
    code: string;
    placement?: string;
}

type FeatureCode = {
    code?: string;
    automatic?: boolean;
    format_specific?: Record<string, unknown>;
};

export type FeatureList = Array<[string, FeatureCode]>;

export interface FeaturesDocument {
    classes?: Record<string, FeatureCode>;
    prefixes?: Record<string, FeatureCode>;
    features?: FeatureList;
    include_paths?: string[];
}

export function generatorStamp(
    code: FeatureCode | undefined
): GeneratorStamp | null {
    const stamp = code?.format_specific?.[GENERATOR_KEY];
    if (!stamp || typeof stamp !== 'object') {
        return null;
    }
    const record = stamp as Partial<GeneratorStamp>;
    if (
        typeof record.generator !== 'string' ||
        typeof record.block !== 'string'
    ) {
        return null;
    }
    return record as GeneratorStamp;
}

export interface FeatureBlockSummary {
    kind: 'class' | 'prefix' | 'feature';
    name: string;
    code: string;
    /** Carries a generator stamp, so Counterpunch can regenerate it. */
    stamped: boolean;
}

/** Stable identity of a block within a features document. */
export function featureBlockKey(
    block: Pick<FeatureBlockSummary, 'kind' | 'name'>,
    index = 0
): string {
    return block.kind === 'feature'
        ? `feature:${block.name}:${index}`
        : `${block.kind}:${block.name}`;
}

function summarizeBlock(
    kind: FeatureBlockSummary['kind'],
    name: string,
    code: FeatureCode | undefined
): FeatureBlockSummary {
    return {
        kind,
        name,
        code: code?.code || '',
        stamped: generatorStamp(code) !== null
    };
}

/**
 * Remove every block marked automatic, whether or not a generator owns it,
 * except those whose key is in `retain`.
 */
export function stripAutomaticBlocks(
    features: FeaturesDocument,
    retain: ReadonlySet<string> = new Set()
): {
    features: FeaturesDocument;
    removed: Array<FeatureBlockSummary & { key: string }>;
    kept: Array<FeatureBlockSummary & { key: string }>;
} {
    const removed: Array<FeatureBlockSummary & { key: string }> = [];
    const kept: Array<FeatureBlockSummary & { key: string }> = [];
    const keep = (
        summary: FeatureBlockSummary,
        key: string,
        automatic: boolean | undefined
    ): boolean => {
        if (!automatic) return true;
        if (retain.has(key)) {
            kept.push({ ...summary, key });
            return true;
        }
        removed.push({ ...summary, key });
        return false;
    };
    const filterMap = (
        kind: 'class' | 'prefix',
        entries: Record<string, FeatureCode> | undefined
    ) => {
        const next: Record<string, FeatureCode> = {};
        for (const [name, code] of Object.entries(entries || {})) {
            const summary = summarizeBlock(kind, name, code);
            if (keep(summary, featureBlockKey(summary), code?.automatic)) {
                next[name] = code;
            }
        }
        return next;
    };
    const classes = filterMap('class', features.classes);
    const prefixes = filterMap('prefix', features.prefixes);
    const list: FeatureList = [];
    const tagCounts = new Map<string, number>();
    for (const entry of features.features || []) {
        const tagIndex = tagCounts.get(entry[0]) ?? 0;
        tagCounts.set(entry[0], tagIndex + 1);
        const summary = summarizeBlock('feature', entry[0], entry[1]);
        if (
            keep(
                summary,
                featureBlockKey(summary, tagIndex),
                entry[1]?.automatic
            )
        ) {
            list.push(entry);
        }
    }
    return {
        features: { ...features, classes, prefixes, features: list },
        removed,
        kept
    };
}

const FEA_NAME = '[A-Za-z_][A-Za-z0-9_.\\-]*';
const FEA_CLASS_DEF_PATTERNS = [
    new RegExp(`@(${FEA_NAME})\\s*=`, 'g'),
    new RegExp(`\\bmarkClass\\b[^;]*?@(${FEA_NAME})\\s*;`, 'g')
];
const FEA_LOOKUP_DEF_PATTERNS = [
    new RegExp(`\\blookup\\s+(${FEA_NAME})\\s*(?:useExtension\\s*)?\\{`, 'g')
];
const FEA_CLASS_REF_PATTERNS = [
    new RegExp(`@(${FEA_NAME})(?![A-Za-z0-9_.\\-]|\\s*=)`, 'g')
];
const FEA_LOOKUP_REF_PATTERNS = [
    new RegExp(`\\blookup\\s+(${FEA_NAME})\\s*;`, 'g')
];

function stripFeaComments(code: string): string {
    return code.replace(/#[^\n]*/g, '');
}

function collectCaptureGroupMatches(
    source: string,
    patterns: readonly RegExp[]
): Set<string> {
    const names = new Set<string>();
    for (const pattern of patterns) {
        for (const match of source.matchAll(pattern)) {
            names.add(match[1]);
        }
    }
    return names;
}

function collectFeaSymbols(
    code: string,
    classPatterns: readonly RegExp[],
    lookupPatterns: readonly RegExp[]
): { classes: Set<string>; lookups: Set<string> } {
    const source = stripFeaComments(code);
    return {
        classes: collectCaptureGroupMatches(source, classPatterns),
        lookups: collectCaptureGroupMatches(source, lookupPatterns)
    };
}

/** Named classes and lookups a piece of feature code defines. */
export const feaDefinitions = (code: string) =>
    collectFeaSymbols(code, FEA_CLASS_DEF_PATTERNS, FEA_LOOKUP_DEF_PATTERNS);

/** Named classes and lookups a piece of feature code uses. */
export const feaReferences = (code: string) =>
    collectFeaSymbols(code, FEA_CLASS_REF_PATTERNS, FEA_LOOKUP_REF_PATTERNS);

/** Every code body in a features document, classes as definitions. */
function documentCode(features: FeaturesDocument): {
    classNames: string[];
    bodies: string[];
} {
    return {
        classNames: Object.keys(features.classes || {}),
        bodies: [
            ...Object.values(features.classes || {}).map((c) => c?.code || ''),
            ...Object.values(features.prefixes || {}).map((c) => c?.code || ''),
            ...(features.features || []).map(([, c]) => c?.code || '')
        ]
    };
}

/** Classes and lookups that are used in `features` but defined nowhere. */
export function undefinedFeaReferences(features: FeaturesDocument): {
    classes: Set<string>;
    lookups: Set<string>;
} {
    const { classNames, bodies } = documentCode(features);
    const definedClasses = new Set(classNames);
    const definedLookups = new Set<string>();
    const usedClasses = new Set<string>();
    const usedLookups = new Set<string>();
    for (const body of bodies) {
        const defs = feaDefinitions(body);
        defs.classes.forEach((name) => definedClasses.add(name));
        defs.lookups.forEach((name) => definedLookups.add(name));
        const refs = feaReferences(body);
        refs.classes.forEach((name) => usedClasses.add(name));
        refs.lookups.forEach((name) => usedLookups.add(name));
    }
    return {
        classes: new Set(
            [...usedClasses].filter((name) => !definedClasses.has(name))
        ),
        lookups: new Set(
            [...usedLookups].filter((name) => !definedLookups.has(name))
        )
    };
}

/** Whether `block` defines any of the missing classes or lookups. */
export function blockDefinesAny(
    block: FeatureBlockSummary,
    missing: { classes: ReadonlySet<string>; lookups: ReadonlySet<string> }
): boolean {
    if (block.kind === 'class' && missing.classes.has(block.name)) {
        return true;
    }
    const defs = feaDefinitions(block.code);
    return (
        [...defs.classes].some((name) => missing.classes.has(name)) ||
        [...defs.lookups].some((name) => missing.lookups.has(name))
    );
}

/** Blocks that carry a generator stamp. */
export function listGeneratedBlocks(
    features: FeaturesDocument
): FeatureBlockSummary[] {
    const out: FeatureBlockSummary[] = [];
    const groups: Array<
        [FeatureBlockSummary['kind'], Array<[string, FeatureCode]>]
    > = [
        ['class', Object.entries(features.classes || {})],
        ['prefix', Object.entries(features.prefixes || {})],
        ['feature', features.features || []]
    ];
    for (const [kind, entries] of groups) {
        for (const [name, code] of entries) {
            if (generatorStamp(code)) {
                out.push({ kind, name, code: code.code || '', stamped: true });
            }
        }
    }
    return out;
}

function buildStampedFeatureCode(
    code: string,
    existing: FeatureCode | undefined,
    stamp: GeneratorStamp
): FeatureCode {
    return {
        code,
        automatic: true,
        format_specific: {
            ...(existing?.format_specific || {}),
            [GENERATOR_KEY]: stamp
        }
    };
}

function applyGeneratorMapEntry(
    map: Record<string, FeatureCode>,
    key: string,
    code: string,
    stamp: GeneratorStamp
): boolean {
    const existing = map[key];
    const existingStamp = generatorStamp(existing);
    if (!code.trim()) {
        if (existing && existingStamp?.generator === stamp.generator) {
            delete map[key];
            return true;
        }
        return false;
    }
    if (
        existing &&
        (existing.automatic !== true ||
            (existingStamp !== null &&
                existingStamp.generator !== stamp.generator))
    ) {
        return false;
    }
    if (existing?.code === code && existing.automatic === true) {
        return false;
    }
    map[key] = buildStampedFeatureCode(code, existing, stamp);
    return true;
}

/** Replace one generator's automatic blocks. Manual blocks are left untouched. */
export function applyGeneratorBlocks(
    features: FeaturesDocument,
    generatorId: string,
    version: string,
    capability: string,
    blocks: readonly GeneratedBlock[]
): FeaturesDocument | null {
    const current = [...(features.features || [])];
    let changed = false;
    const prefixes = { ...(features.prefixes || {}) };
    for (const block of blocks) {
        const stamp: GeneratorStamp = {
            generator: generatorId,
            version,
            block: block.block,
            capability
        };
        if (block.placement === 'prefix') {
            if (
                applyGeneratorMapEntry(prefixes, block.block, block.code, stamp)
            ) {
                changed = true;
            }
            continue;
        }
        const index = current.findIndex(([tag, code]) => {
            const existingStamp = generatorStamp(code);
            return (
                tag === block.tag &&
                existingStamp?.generator === generatorId &&
                existingStamp.block === block.block
            );
        });
        if (index >= 0 && current[index][1].automatic === false) {
            continue;
        }
        if (!block.code.trim()) {
            if (index >= 0) {
                current.splice(index, 1);
                changed = true;
            }
            continue;
        }
        const existing = index >= 0 ? current[index][1] : undefined;
        if (existing?.code === block.code && existing.automatic === true) {
            continue;
        }
        changed = true;
        const entry: [string, FeatureCode] = [
            block.tag,
            buildStampedFeatureCode(block.code, existing, stamp)
        ];
        if (index >= 0) {
            current.splice(index, 1);
        }
        if (block.placement === 'first') {
            const firstOwned = current.findIndex(
                ([, code]) => generatorStamp(code)?.generator === generatorId
            );
            current.splice(firstOwned >= 0 ? firstOwned : 0, 0, entry);
        } else if (index >= 0) {
            current.splice(index, 0, entry);
        } else {
            current.push(entry);
        }
    }
    return changed ? { ...features, features: current, prefixes } : null;
}

/** Replace one generator's automatic classes. Manual classes are left untouched. */
export function applyGeneratorClasses(
    features: FeaturesDocument,
    generatorId: string,
    version: string,
    capability: string,
    classes: readonly GeneratedClass[]
): FeaturesDocument | null {
    const current = { ...(features.classes || {}) };
    let changed = false;
    for (const item of classes) {
        if (
            applyGeneratorMapEntry(current, item.name, item.code, {
                generator: generatorId,
                version,
                block: item.block,
                capability
            })
        ) {
            changed = true;
        }
    }
    return changed ? { ...features, classes: current } : null;
}

export function managedInputs(
    features: FeaturesDocument | undefined,
    generatorId: string,
    block: string
): string[] {
    const entry = (features?.features || []).find(([, code]) => {
        const stamp = generatorStamp(code);
        return stamp?.generator === generatorId && stamp.block === block;
    });
    if (!entry?.[1].code) {
        return [];
    }
    return entry[1].code
        .split('\n')
        .map((line) => line.match(/^\s*sub\s+(\S+)\s+by\s+/)?.[1])
        .filter((name): name is string => Boolean(name));
}
