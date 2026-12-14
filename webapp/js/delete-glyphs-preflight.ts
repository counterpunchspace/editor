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
    del: ReadonlySet<string>,
    first: Record<string, string[]> | undefined,
    second: Record<string, string[]> | undefined
) {
    const relatedLeftKeys = new Set(del),
        relatedRightKeys = new Set(del),
        removedLeftKeys = new Set(del),
        removedRightKeys = new Set(del);
    for (const [g, rel, rem] of [
        [first, relatedLeftKeys, removedLeftKeys],
        [second, relatedRightKeys, removedRightKeys]
    ] as const) {
        for (const [name, ms] of Object.entries(g || {})) {
            if (!Array.isArray(ms) || !ms.some((m) => del.has(m))) continue;
            const k = `@${name.startsWith('@') ? name.slice(1) : name}`;
            rel.add(k);
            if (!ms.some((m) => !del.has(m))) rem.add(k);
        }
    }
    return {
        relatedLeftKeys,
        relatedRightKeys,
        removedLeftKeys,
        removedRightKeys
    };
}

function walkKern(
    k: unknown,
    mapOk: boolean,
    fn: (l: string, r: string, v: number) => void
): void {
    if (!k || typeof k !== 'object') return;
    const ents: Iterable<[unknown, unknown]> =
        mapOk && k instanceof Map
            ? k.entries()
            : Object.entries(k as Record<string, unknown>);
    for (const [raw, val] of ents) {
        const key = String(raw);
        if (typeof val === 'number') {
            const i = key.indexOf(':');
            if (i >= 0) fn(key.slice(0, i), key.slice(i + 1), val);
        } else if (val && typeof val === 'object') {
            const rows: Iterable<[unknown, unknown]> =
                mapOk && val instanceof Map
                    ? val.entries()
                    : Object.entries(val as Record<string, unknown>);
            for (const [r, pv] of rows)
                if (typeof pv === 'number') fn(key, String(r), pv);
        }
    }
}

export const forEachKerningPair = (
    k: unknown,
    fn: (l: string, r: string, v: number) => void
): void => walkKern(k, false, fn);
export const kerningPairIsAffected = (
    l: string,
    r: string,
    lk: ReadonlySet<string>,
    rk: ReadonlySet<string>
): boolean => lk.has(l) || rk.has(r);
export const flattenKerningMap = (k: unknown): Record<string, number> => {
    const out: Record<string, number> = {};
    walkKern(k, true, (l, r, v) => {
        out[`${l}:${r}`] = v;
    });
    return out;
};
export const filterKerningMap = (
    k: unknown,
    lk: ReadonlySet<string>,
    rk: ReadonlySet<string>
): Record<string, number> => {
    const out: Record<string, number> = {};
    walkKern(k, false, (l, r, v) => {
        if (!lk.has(l) && !rk.has(r)) out[`${l}:${r}`] = v;
    });
    return out;
};

const w = () => getRustDocBackend();
const dj = (s: ReadonlySet<string>) => JSON.stringify([...s]);
export const countDeletedGlyphTokensInFeatureCode = (
    c: string,
    d: ReadonlySet<string>
): number =>
    !c || !d.size
        ? 0
        : w().core_count_deleted_glyph_tokens_in_feature_code!(c, dj(d));
export const collectFeatureLinesReferencingDeletedGlyphs = (
    c: string,
    d: ReadonlySet<string>
): GlyphDeleteFeatureLine[] =>
    !c || !d.size
        ? []
        : JSON.parse(
              w().core_collect_feature_lines_referencing_deleted_glyphs!(
                  c,
                  dj(d)
              )
          );
export const featureCodeReferencesDeletedGlyph = (
    c: string,
    d: ReadonlySet<string>
): boolean =>
    !c || !d.size
        ? false
        : w().core_feature_code_references_deleted_glyph!(c, dj(d));
export const stripDeletedGlyphTokensFromClassCode = (
    c: string,
    d: ReadonlySet<string>
): string => w().core_strip_deleted_glyph_tokens_from_class_code!(c, dj(d));
export const commentOutFeatureLinesReferencingDeletedGlyphs = (
    c: string,
    d: ReadonlySet<string>
): string =>
    !c || !d.size
        ? c
        : w().core_comment_out_feature_lines_referencing_deleted_glyphs!(
              c,
              dj(d)
          );
