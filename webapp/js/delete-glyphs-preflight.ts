import { getRustDocBackend } from './rust-doc-store';

export type GlyphDeleteFeatureLine = { lineNumber: number; text: string };
export type GlyphDeleteFeatureHit = {
    kind: 'feature' | 'class' | 'prefix';
    name: string;
    lines: GlyphDeleteFeatureLine[];
};
export type GlyphDeleteMetricsHit = {
    glyphName: string;
    leftKey: string | null;
    rightKey: string | null;
};
export type GlyphDeleteKernStationColumn = { id: string; label: string };
export type GlyphDeleteKernPair = {
    left: string;
    right: string;
    values: Array<number | null>;
    willRemove: boolean;
};
export type GlyphDeletePreflight = {
    featureReferences: number;
    metricsKeyReferences: number;
    componentReferences: number;
    kerningPairReferences: number;
    featureHits: GlyphDeleteFeatureHit[];
    metricsHits: GlyphDeleteMetricsHit[];
    componentGlyphNames: string[];
    kerningStations: GlyphDeleteKernStationColumn[];
    kerningLtrHits: GlyphDeleteKernPair[];
    kerningRtlHits: GlyphDeleteKernPair[];
};

export function buildAffectedKerningKeys(
    deleted: ReadonlySet<string>,
    firstGroups: Record<string, string[]> | undefined,
    secondGroups: Record<string, string[]> | undefined
) {
    const relatedLeftKeys = new Set(deleted),
        relatedRightKeys = new Set(deleted);
    const removedLeftKeys = new Set(deleted),
        removedRightKeys = new Set(deleted);
    const add = (
        g: Record<string, string[]> | undefined,
        rel: Set<string>,
        rem: Set<string>
    ) => {
        for (const [name, members] of Object.entries(g || {})) {
            if (!Array.isArray(members) || !members.some((m) => deleted.has(m)))
                continue;
            const key = `@${name.startsWith('@') ? name.slice(1) : name}`;
            rel.add(key);
            if (!members.some((m) => !deleted.has(m))) rem.add(key);
        }
    };
    add(firstGroups, relatedLeftKeys, removedLeftKeys);
    add(secondGroups, relatedRightKeys, removedRightKeys);
    return {
        relatedLeftKeys,
        relatedRightKeys,
        removedLeftKeys,
        removedRightKeys
    };
}

function walkKern(
    k: unknown,
    acceptMap: boolean,
    onPair: (l: string, r: string, v: number) => void
): void {
    if (!k || typeof k !== 'object') return;
    const entries: Iterable<[unknown, unknown]> =
        acceptMap && k instanceof Map
            ? k.entries()
            : Object.entries(k as Record<string, unknown>);
    for (const [raw, val] of entries) {
        const key = String(raw);
        if (typeof val === 'number') {
            const i = key.indexOf(':');
            if (i >= 0) onPair(key.slice(0, i), key.slice(i + 1), val);
            continue;
        }
        if (!val || typeof val !== 'object') continue;
        const rows: Iterable<[unknown, unknown]> =
            acceptMap && val instanceof Map
                ? val.entries()
                : Object.entries(val as Record<string, unknown>);
        for (const [r, pv] of rows)
            if (typeof pv === 'number') onPair(key, String(r), pv);
    }
}

export const forEachKerningPair = (
    k: unknown,
    onPair: (l: string, r: string, v: number) => void
): void => walkKern(k, false, onPair);
export const kerningPairIsAffected = (
    l: string,
    r: string,
    lk: ReadonlySet<string>,
    rk: ReadonlySet<string>
): boolean => lk.has(l) || rk.has(r);
export function flattenKerningMap(k: unknown): Record<string, number> {
    const out: Record<string, number> = {};
    walkKern(k, true, (l, r, v) => {
        out[`${l}:${r}`] = v;
    });
    return out;
}
export function filterKerningMap(
    k: unknown,
    lk: ReadonlySet<string>,
    rk: ReadonlySet<string>
): Record<string, number> {
    const out: Record<string, number> = {};
    walkKern(k, false, (l, r, v) => {
        if (!lk.has(l) && !rk.has(r)) out[`${l}:${r}`] = v;
    });
    return out;
}

const wasm = () => {
    const b = getRustDocBackend();
    if (!b?.core_count_deleted_glyph_tokens_in_feature_code)
        throw new Error('Rust WASM preflight helpers are not loaded.');
    return b;
};
const delJson = (s: ReadonlySet<string>) => JSON.stringify(Array.from(s));

export const countDeletedGlyphTokensInFeatureCode = (
    code: string,
    del: ReadonlySet<string>
): number =>
    !code || !del.size
        ? 0
        : wasm().core_count_deleted_glyph_tokens_in_feature_code!(
              code,
              delJson(del)
          );
export const collectFeatureLinesReferencingDeletedGlyphs = (
    code: string,
    del: ReadonlySet<string>
): GlyphDeleteFeatureLine[] =>
    !code || !del.size
        ? []
        : JSON.parse(
              wasm().core_collect_feature_lines_referencing_deleted_glyphs!(
                  code,
                  delJson(del)
              )
          );
export const featureCodeReferencesDeletedGlyph = (
    code: string,
    del: ReadonlySet<string>
): boolean =>
    !code || !del.size
        ? false
        : wasm().core_feature_code_references_deleted_glyph!(
              code,
              delJson(del)
          );
export const stripDeletedGlyphTokensFromClassCode = (
    code: string,
    del: ReadonlySet<string>
): string =>
    wasm().core_strip_deleted_glyph_tokens_from_class_code!(code, delJson(del));
export const commentOutFeatureLinesReferencingDeletedGlyphs = (
    code: string,
    del: ReadonlySet<string>
): string =>
    !code || !del.size
        ? code
        : wasm().core_comment_out_feature_lines_referencing_deleted_glyphs!(
              code,
              delJson(del)
          );
