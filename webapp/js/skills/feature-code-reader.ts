/**
 * Read existing OpenType feature code (`tnum`, `pnum`, `onum`, `lnum`, `zero`,
 * `numr`, `dnom`, `sups`, `subs`, `sinf`, `smcp`, `c2sc`, `case`, `locl`) so
 * Convert to Counterpunch and Manage Languages do not rely on glyph-name
 * suffixes alone.
 */

import type { FeaturesDocument } from './managed-features';

export type FigureSetKey = 'lf' | 'tf' | 'osf' | 'tosf';
export type FigureWidth = 'proportional' | 'tabular';
export type FigureHeight = 'lining' | 'oldstyle';

// Keep local copy to avoid circular import with languages-model.ts (which
// imports parseFontFeatures from this module at top level).
const DIGITS = [
    'zero',
    'one',
    'two',
    'three',
    'four',
    'five',
    'six',
    'seven',
    'eight',
    'nine'
] as const;

const DIGIT_SET = new Set<string>(DIGITS);

export const KNOWN_LOCL_TAGS = new Set<string>([
    'BGR',
    'SRB',
    'MKD',
    'RUS',
    'UKR',
    'PLK',
    'NSM',
    'NAV',
    'LVI',
    'MAH',
    'ROM',
    'MOL',
    'CAT',
    'NLD',
    'TRK',
    'AZE',
    'CRT',
    'TAT',
    'EWE',
    'URD',
    'FAR',
    'SND',
    'KSH'
]);

export interface SimpleSub {
    src: string;
    dst: string;
}

export interface LoclSub {
    script: string;
    language: string;
    src: string;
    dst: string;
}

export interface FigureSuffixInfo {
    /** Suffix on `zero`, e.g. `""` for default `zero`, `".tf"`, `".tnum"`. */
    suffix: string;
    width: FigureWidth | null;
    height: FigureHeight | null;
    /** Resolved canonical key when both width and height are known from features. */
    resolved: FigureSetKey | null;
    /** Suffixes linked to this one via `tnum`/`pnum` (guaranteed same height). */
    sameHeightAs: Set<string>;
    /** Suffixes linked to this one via `onum`/`lnum` (guaranteed same width). */
    sameWidthAs: Set<string>;
}

export interface FigureFeatureAnalysis {
    /** Whether any of `tnum`, `pnum`, `onum`, `lnum` had digit substitutions. */
    hasFeatureRules: boolean;
    /** Info keyed by suffix (including `""` for default `zero`..`nine`). */
    bySuffix: Map<string, FigureSuffixInfo>;
    /** Canonical key -> suffix in this font, only for sets fully resolved by features. */
    resolvedByKey: Partial<Record<FigureSetKey, string>>;
}

export interface ParsedFeatures {
    byTag: Record<string, SimpleSub[]>;
    locl: LoclSub[];
    figures: FigureFeatureAnalysis;
}

function stripComments(code: string): string {
    return code.replace(/#[^\n]*/g, '');
}

function splitGlyphSuffix(name: string): { base: string; suffix: string } {
    const dot = name.indexOf('.');
    return dot < 0
        ? { base: name, suffix: '' }
        : { base: name.slice(0, dot), suffix: name.slice(dot) };
}

function collectClasses(
    features: FeaturesDocument | null | undefined
): Map<string, string[]> {
    const raw = new Map<string, string[]>();
    if (!features) return raw;

    const addRaw = (name: string, body: string): void => {
        const key = name.startsWith('@') ? name : `@${name}`;
        const tokens = stripComments(body)
            .replace(/[\[\];]/g, ' ')
            .split(/\s+/)
            .filter(Boolean);
        if (tokens.length > 0) {
            raw.set(key, tokens);
        }
    };

    for (const [name, entry] of Object.entries(features.classes || {})) {
        if (entry?.code) addRaw(name, entry.code);
    }

    const scanInline = (code: string | undefined): void => {
        if (!code) return;
        const clean = stripComments(code);
        const re = /(@[A-Za-z0-9._-]+)\s*=\s*\[([^\]]*)\]\s*;/g;
        let m: RegExpExecArray | null;
        while ((m = re.exec(clean)) !== null) {
            addRaw(m[1]!, m[2]!);
        }
    };

    for (const entry of Object.values(features.prefixes || {})) {
        scanInline(entry?.code);
    }
    for (const [, entry] of features.features || []) {
        scanInline(entry?.code);
    }

    // Expand nested class references up to 4 levels deep.
    const expanded = new Map<string, string[]>();
    const resolve = (
        key: string,
        depth: number,
        seen: Set<string>
    ): string[] => {
        if (expanded.has(key)) return expanded.get(key)!;
        if (depth > 4 || seen.has(key)) return [];
        const tokens = raw.get(key);
        if (!tokens) return [];
        seen.add(key);
        const out: string[] = [];
        for (const tok of tokens) {
            if (tok.startsWith('@')) {
                out.push(...resolve(tok, depth + 1, seen));
            } else {
                out.push(tok);
            }
        }
        seen.delete(key);
        expanded.set(key, out);
        return out;
    };

    for (const key of raw.keys()) {
        resolve(key, 0, new Set());
    }
    return expanded;
}

function collectLookups(
    features: FeaturesDocument | null | undefined
): Map<string, string> {
    const lookups = new Map<string, string>();
    if (!features) return lookups;

    const scan = (code: string | undefined): void => {
        if (!code) return;
        const clean = stripComments(code);
        const re = /\blookup\s+([A-Za-z0-9._-]+)\s*\{([\s\S]*?)\}\s*\1\s*;/g;
        let m: RegExpExecArray | null;
        while ((m = re.exec(clean)) !== null) {
            lookups.set(m[1]!, m[2]!);
        }
    };

    for (const entry of Object.values(features.prefixes || {})) {
        scan(entry?.code);
    }
    for (const [, entry] of features.features || []) {
        scan(entry?.code);
    }
    return lookups;
}

function expandGlyphAtom(
    atom: string,
    classes: ReadonlyMap<string, string[]>
): string[] {
    const trimmed = atom.trim();
    if (!trimmed) return [];
    if (trimmed.startsWith('[')) {
        const inner = trimmed.slice(1, trimmed.endsWith(']') ? -1 : undefined);
        const out: string[] = [];
        for (const tok of inner.split(/\s+/).filter(Boolean)) {
            if (tok.startsWith('@')) {
                out.push(...(classes.get(tok) || []));
            } else {
                out.push(tok);
            }
        }
        return out;
    }
    if (trimmed.startsWith('@')) {
        return classes.get(trimmed) || [];
    }
    return [trimmed];
}

function extractSimpleSubsFromStatement(
    stmt: string,
    classes: ReadonlyMap<string, string[]>
): SimpleSub[] {
    // Match 1-to-1 / parallel-class substitutions:
    //   sub A by B;
    //   sub [A B] by [C D];
    //   sub @A by @B;
    // Ignore contextual rules containing `'` or multi-glyph sequences before `by`.
    const m =
        /^(?:sub|substitute)\s+(\[[^\]]+\]|@[A-Za-z0-9._-]+|[A-Za-z0-9._-]+)\s+by\s+(\[[^\]]+\]|@[A-Za-z0-9._-]+|[A-Za-z0-9._-]+)$/.exec(
            stmt.trim()
        );
    if (!m) return [];
    const srcs = expandGlyphAtom(m[1]!, classes);
    const dsts = expandGlyphAtom(m[2]!, classes);
    if (srcs.length === 0 || srcs.length !== dsts.length) return [];
    const out: SimpleSub[] = [];
    for (let i = 0; i < srcs.length; i++) {
        const s = srcs[i]!;
        const d = dsts[i]!;
        if (s !== d) out.push({ src: s, dst: d });
    }
    return out;
}

function extractSubsFromBlock(
    code: string,
    classes: ReadonlyMap<string, string[]>,
    lookups: ReadonlyMap<string, string>,
    depth = 0
): SimpleSub[] {
    if (depth > 3) return [];
    const clean = stripComments(code);
    const out: SimpleSub[] = [];
    // Split on `;` after flattening lookup headers so nested lookup statements are seen.
    const statements = clean
        .replace(/\blookup\s+[A-Za-z0-9._-]+\s*\{/g, '')
        .replace(/\}\s*[A-Za-z0-9._-]+\s*;/g, ';')
        .split(';');
    for (const rawStmt of statements) {
        const stmt = rawStmt.trim();
        if (!stmt) continue;
        const lookupRef = /^lookup\s+([A-Za-z0-9._-]+)$/.exec(stmt);
        if (lookupRef) {
            const body = lookups.get(lookupRef[1]!);
            if (body) {
                out.push(
                    ...extractSubsFromBlock(body, classes, lookups, depth + 1)
                );
            }
            continue;
        }
        out.push(...extractSimpleSubsFromStatement(stmt, classes));
    }
    return out;
}

function extractLoclSubs(
    code: string,
    classes: ReadonlyMap<string, string[]>,
    lookups: ReadonlyMap<string, string>
): LoclSub[] {
    const clean = stripComments(code);
    const out: LoclSub[] = [];
    let script = 'DFLT';
    let language = 'dflt';

    // Remove inline lookup definitions while keeping statements inside them in order.
    const normalized = clean
        .replace(/\blookup\s+[A-Za-z0-9._-]+\s*\{/g, '')
        .replace(/\}\s*[A-Za-z0-9._-]+\s*;/g, ';');

    for (const rawStmt of normalized.split(';')) {
        const stmt = rawStmt.trim();
        if (!stmt) continue;

        const scriptMatch = /^script\s+([A-Za-z0-9_]{3,4})$/.exec(stmt);
        if (scriptMatch) {
            script = scriptMatch[1]!;
            language = 'dflt';
            continue;
        }

        const langMatch =
            /^language\s+([A-Za-z0-9_]{3,4})(?:\s+(?:exclude_dflt|include_dflt))?$/.exec(
                stmt
            );
        if (langMatch) {
            language = langMatch[1]!.trim();
            continue;
        }

        const lookupRef = /^lookup\s+([A-Za-z0-9._-]+)$/.exec(stmt);
        if (lookupRef) {
            const body = lookups.get(lookupRef[1]!);
            if (body && language !== 'dflt') {
                for (const sub of extractSubsFromBlock(
                    body,
                    classes,
                    lookups,
                    1
                )) {
                    out.push({ script, language, src: sub.src, dst: sub.dst });
                }
            }
            continue;
        }

        if (language !== 'dflt') {
            for (const sub of extractSimpleSubsFromStatement(stmt, classes)) {
                out.push({ script, language, src: sub.src, dst: sub.dst });
            }
        }
    }

    return out;
}

function figureKeyFor(
    width: FigureWidth | null,
    height: FigureHeight | null
): FigureSetKey | null {
    if (!width || !height) return null;
    if (width === 'proportional' && height === 'lining') return 'lf';
    if (width === 'tabular' && height === 'lining') return 'tf';
    if (width === 'proportional' && height === 'oldstyle') return 'osf';
    return 'tosf';
}

function analyzeFigureFeatures(
    byTag: Record<string, SimpleSub[]>
): FigureFeatureAnalysis {
    const bySuffix = new Map<string, FigureSuffixInfo>();
    const ensure = (suffix: string): FigureSuffixInfo => {
        let info = bySuffix.get(suffix);
        if (!info) {
            info = {
                suffix,
                width: null,
                height: null,
                resolved: null,
                sameHeightAs: new Set<string>(),
                sameWidthAs: new Set<string>()
            };
            bySuffix.set(suffix, info);
        }
        return info;
    };

    const digitPairs = (
        tag: 'tnum' | 'pnum' | 'onum' | 'lnum'
    ): Array<[string, string]> => {
        const seen = new Set<string>();
        const out: Array<[string, string]> = [];
        for (const { src, dst } of byTag[tag] || []) {
            const s = splitGlyphSuffix(src);
            const d = splitGlyphSuffix(dst);
            if (!DIGIT_SET.has(s.base) || s.base !== d.base) continue;
            // Ignore slashed-zero compounds like `.zero` / `.slash` when inferring figure sets.
            if (
                s.suffix.includes('.zero') ||
                d.suffix.includes('.zero') ||
                s.suffix.includes('.slash') ||
                d.suffix.includes('.slash')
            ) {
                continue;
            }
            const key = `${s.suffix}=>${d.suffix}`;
            if (seen.has(key)) continue;
            seen.add(key);
            out.push([s.suffix, d.suffix]);
        }
        return out;
    };

    let hasFeatureRules = false;

    const figureTagRules: ReadonlyArray<
        | {
              tag: 'tnum' | 'pnum';
              dim: 'width';
              srcVal: FigureWidth;
              dstVal: FigureWidth;
              link: 'sameHeightAs';
          }
        | {
              tag: 'onum' | 'lnum';
              dim: 'height';
              srcVal: FigureHeight;
              dstVal: FigureHeight;
              link: 'sameWidthAs';
          }
    > = [
        {
            tag: 'tnum',
            dim: 'width',
            srcVal: 'proportional',
            dstVal: 'tabular',
            link: 'sameHeightAs'
        },
        {
            tag: 'pnum',
            dim: 'width',
            srcVal: 'tabular',
            dstVal: 'proportional',
            link: 'sameHeightAs'
        },
        {
            tag: 'onum',
            dim: 'height',
            srcVal: 'lining',
            dstVal: 'oldstyle',
            link: 'sameWidthAs'
        },
        {
            tag: 'lnum',
            dim: 'height',
            srcVal: 'oldstyle',
            dstVal: 'lining',
            link: 'sameWidthAs'
        }
    ];
    for (const rule of figureTagRules) {
        for (const [srcSuf, dstSuf] of digitPairs(rule.tag)) {
            hasFeatureRules = true;
            const a = ensure(srcSuf);
            const b = ensure(dstSuf);
            if (rule.dim === 'width') {
                a.width = a.width ?? rule.srcVal;
                b.width = rule.dstVal;
            } else {
                a.height = a.height ?? rule.srcVal;
                b.height = rule.dstVal;
            }
            a[rule.link].add(dstSuf);
            b[rule.link].add(srcSuf);
        }
    }

    // Propagate height across tnum/pnum edges and width across onum/lnum edges.
    let changed = true;
    while (changed) {
        changed = false;
        for (const info of bySuffix.values()) {
            if (info.height) {
                for (const peerSuf of info.sameHeightAs) {
                    const peer = bySuffix.get(peerSuf);
                    if (peer && !peer.height) {
                        peer.height = info.height;
                        changed = true;
                    }
                }
            }
            if (info.width) {
                for (const peerSuf of info.sameWidthAs) {
                    const peer = bySuffix.get(peerSuf);
                    if (peer && !peer.width) {
                        peer.width = info.width;
                        changed = true;
                    }
                }
            }
        }
    }

    const resolvedByKey: Partial<Record<FigureSetKey, string>> = {};
    for (const info of bySuffix.values()) {
        info.resolved = figureKeyFor(info.width, info.height);
        if (info.resolved && resolvedByKey[info.resolved] === undefined) {
            resolvedByKey[info.resolved] = info.suffix;
        }
    }

    return { hasFeatureRules, bySuffix, resolvedByKey };
}

const READ_TAGS = new Set<string>([
    'tnum',
    'pnum',
    'onum',
    'lnum',
    'zero',
    'numr',
    'dnom',
    'sups',
    'subs',
    'sinf',
    'ordn',
    'smcp',
    'c2sc',
    'pcap',
    'c2pc',
    'case',
    'titl',
    'rtlm',
    'frac',
    'init',
    'medi',
    'fina'
]);

export interface GlyphFeatureKerningRole {
    /** True when the glyph is tabular (`tnum` target, or default `0–9` proven tabular). */
    tabular?: boolean;
    /** OpenType feature tags that produce this glyph via substitution. */
    features?: string[];
    /** Source glyph name from the first matching feature substitution (e.g. `hyphen` for `capHyphen`). */
    featureSource?: string;
}

const KERNING_ROLE_TAGS = [
    'tnum',
    'pnum',
    'onum',
    'lnum',
    'zero',
    'numr',
    'dnom',
    'sups',
    'subs',
    'sinf',
    'ordn',
    'smcp',
    'c2sc',
    'pcap',
    'c2pc',
    'case',
    'titl',
    'rtlm',
    'init',
    'medi',
    'fina'
] as const;

/**
 * Extract per-glyph kerning-group roles from existing OpenType feature code
 * (before Convert to Counterpunch rewrites features), so non-standard suffixes
 * (`.cap`, `.tab`, `.tnum`, `capHyphen`) and un-suffixed tabular default `0–9`
 * are classified accurately.
 */
export function extractKerningFeatureRoles(
    features: FeaturesDocument | null | undefined,
    options?: { defaultZeroHint?: string | null }
): Map<string, GlyphFeatureKerningRole> {
    const roles = new Map<string, GlyphFeatureKerningRole>();
    const parsed = parseFontFeatures(features);

    const ensure = (glyphName: string): GlyphFeatureKerningRole => {
        let entry = roles.get(glyphName);
        if (!entry) {
            entry = {};
            roles.set(glyphName, entry);
        }
        return entry;
    };

    const addFeature = (glyphName: string, tag: string, src?: string): void => {
        const entry = ensure(glyphName);
        if (!entry.features) entry.features = [];
        if (!entry.features.includes(tag)) entry.features.push(tag);
        if (src && !entry.featureSource && src !== glyphName) {
            entry.featureSource = src;
        }
    };

    for (const tag of KERNING_ROLE_TAGS) {
        const subs = parsed.byTag[tag];
        if (!subs) continue;
        for (const sub of subs) {
            if (!sub.dst) continue;
            addFeature(sub.dst, tag, sub.src);
            if (tag === 'tnum') {
                ensure(sub.dst).tabular = true;
            }
        }
    }

    // Mark digits whose suffix (including `""` for default `0–9`) is proven tabular
    // by `tnum`/`pnum`/`onum`/`lnum` analysis (e.g. default `zero`..`nine` when `pnum`
    // substitutes them out and `tnum` targets them or does not).
    for (const [suffix, info] of parsed.figures.bySuffix.entries()) {
        if (info.width === 'tabular') {
            for (const digit of DIGITS) {
                const glyphName = suffix ? `${digit}${suffix}` : digit;
                ensure(glyphName).tabular = true;
            }
        }
    }

    // Fallback: if no figure feature rules resolved default `0–9`, honor saved stand-in hint.
    if (
        !parsed.figures.bySuffix.get('')?.width &&
        (options?.defaultZeroHint === 'tf' ||
            options?.defaultZeroHint === 'tosf')
    ) {
        for (const digit of DIGITS) {
            ensure(digit).tabular = true;
        }
    }

    // Propagate tabular flag through `zero` (slashed zero of a tabular zero is still tabular).
    for (const sub of parsed.byTag.zero || []) {
        if (sub.src && sub.dst && roles.get(sub.src)?.tabular) {
            ensure(sub.dst).tabular = true;
        }
    }

    return roles;
}

export function parseFontFeatures(
    features: FeaturesDocument | null | undefined
): ParsedFeatures {
    const byTag: Record<string, SimpleSub[]> = {};
    const locl: LoclSub[] = [];

    if (!features?.features?.length) {
        return {
            byTag,
            locl,
            figures: {
                hasFeatureRules: false,
                bySuffix: new Map(),
                resolvedByKey: {}
            }
        };
    }

    const classes = collectClasses(features);
    const lookups = collectLookups(features);

    for (const [tag, entry] of features.features) {
        if (!entry?.code) continue;
        if (tag === 'locl') {
            locl.push(...extractLoclSubs(entry.code, classes, lookups));
        } else if (READ_TAGS.has(tag)) {
            const subs = extractSubsFromBlock(entry.code, classes, lookups);
            if (subs.length > 0) {
                (byTag[tag] ??= []).push(...subs);
            }
        }
    }

    return {
        byTag,
        locl,
        figures: analyzeFigureFeatures(byTag)
    };
}

/**
 * Plan safe, unambiguous canonical suffix renames from existing OpenType
 * feature code so Convert to Counterpunch normalizes unconventional suffixes
 * (`.tnum`, `.smcp`, `.locl` under `language URD`, `.sami`, `.numerator`, etc.)
 * before Counterpunch's feature generators take over.
 *
 * Ambiguous cases (e.g. `.tnum` with no `onum`/`lnum` to tell lining vs
 * oldstyle, or a single glyph shared across multiple `locl` language tags)
 * are intentionally left untouched for Manage Languages onboarding.
 */
export function planFeatureAwareSuffixRenames(
    features: FeaturesDocument | null | undefined,
    glyphNames: ReadonlySet<string>,
    encodedGlyphNames: ReadonlySet<string>,
    baseRenames: ReadonlyMap<string, string> = new Map()
): Map<string, string> {
    const parsed = parseFontFeatures(features);
    const renames = new Map<string, string>();
    const usedTargets = new Set<string>(glyphNames);

    const canonicalName = (name: string): string =>
        baseRenames.get(name) ?? name;

    const propose = (from: string, to: string): void => {
        if (!from || !to || from === to) return;
        if (!glyphNames.has(from)) return;
        // Never rename an encoded glyph by feature suffix — Glyph Data owns encoded names.
        if (encodedGlyphNames.has(from)) return;
        // Only rename suffixed (unencoded variant) glyphs.
        if (!from.includes('.')) return;
        if (renames.has(from)) return;
        if (usedTargets.has(to)) return;
        renames.set(from, to);
        usedTargets.add(to);
    };

    // 1. locl: `language TAG; sub base by dst;` -> `<canonicalBase>.locl<TAG>`
    // Only when `dst` is targeted by a single known language tag and a single base glyph.
    const loclTargets = new Map<
        string,
        { bases: Set<string>; tags: Set<string> }
    >();
    for (const rule of parsed.locl) {
        if (!glyphNames.has(rule.dst) || encodedGlyphNames.has(rule.dst))
            continue;
        if (!rule.dst.includes('.')) continue;
        const entry = loclTargets.get(rule.dst) ?? {
            bases: new Set<string>(),
            tags: new Set<string>()
        };
        entry.bases.add(canonicalName(rule.src));
        entry.tags.add(rule.language);
        loclTargets.set(rule.dst, entry);
    }
    for (const [dst, info] of loclTargets) {
        if (info.tags.size !== 1 || info.bases.size !== 1) continue;
        const [tag] = info.tags;
        if (!KNOWN_LOCL_TAGS.has(tag)) continue;
        const [base] = info.bases;
        // Skip already-canonical `.locl<TAG>` (exact tag boundary, e.g. `.loclSRB` or `.loclSRB.sc`).
        if (new RegExp(`\\.locl${tag}(?:\\.|$)`).test(dst)) continue;
        propose(dst, `${base}.locl${tag}`);
    }

    // 2. Figures: only when feature code unambiguously resolved BOTH width and height.
    for (const info of parsed.figures.bySuffix.values()) {
        if (!info.suffix || !info.resolved) continue;
        const canonicalSuffix = `.${info.resolved}`;
        if (info.suffix === canonicalSuffix) continue;
        for (const d of DIGITS) {
            const from = `${d}${info.suffix}`;
            const to = `${d}${canonicalSuffix}`;
            if (glyphNames.has(from)) {
                propose(from, to);
            }
        }
    }

    // 3. Slashed zero: `sub zero by zero.<other>;` -> `zero.zero`
    for (const { src, dst } of parsed.byTag.zero || []) {
        if (src === 'zero' && dst !== 'zero.zero' && dst.startsWith('zero.')) {
            propose(dst, 'zero.zero');
        }
    }

    // 4. Small caps: `sub a by a.smcp;` (or `A.sc` when lowercase base exists) -> `a.sc`
    for (const { src, dst } of parsed.byTag.smcp || []) {
        const base = canonicalName(src);
        if (!base.includes('.') && dst.endsWith('.smcp')) {
            propose(dst, `${base}.sc`);
        }
    }

    // 5. Numerators / denominators: `sub zero by zero.numerator;` -> `zero.numr`
    for (const tag of ['numr', 'dnom'] as const) {
        for (const { src, dst } of parsed.byTag[tag] || []) {
            if (
                DIGIT_SET.has(src) &&
                dst.includes('.') &&
                dst !== `${src}.${tag}`
            ) {
                propose(dst, `${src}.${tag}`);
            }
        }
    }

    // 6. Superscripts / subscripts: `sub zero by zero.superior;` -> `zero.sups`
    for (const [tag, canonical] of [
        ['sups', 'sups'],
        ['subs', 'subs']
    ] as const) {
        for (const { src, dst } of parsed.byTag[tag] || []) {
            if (
                DIGIT_SET.has(src) &&
                dst.includes('.') &&
                dst !== `${src}.${canonical}`
            ) {
                propose(dst, `${src}.${canonical}`);
            }
        }
    }

    // 7. Case-sensitive forms: `sub parenleft by parenleft.cap;` -> `parenleft.case`
    for (const { src, dst } of parsed.byTag.case || []) {
        const base = canonicalName(src);
        if (!base.includes('.') && dst.endsWith('.cap')) {
            propose(dst, `${base}.case`);
        }
    }

    return renames;
}
