/**
 * Loader and types for the pre-built language catalog (Hyperglot characters,
 * CLDR >=10% countries/regions, Google Fonts speaker counts) and OFL preview
 * glyph outlines.
 */

export type ScriptDataKey = 'Latn' | 'Cyrl' | 'Grek' | 'Arab';

export interface LanguageEntry {
    id: string;
    name: string;
    auto: string;
    pop: number;
    regions: string[];
    where: string[];
    n: number;
    base: string;
    m: string;
    a: string;
    p: number;
    d: number;
    c: number;
}

export interface LanguagesCatalog {
    langs: Record<ScriptDataKey, LanguageEntry[]>;
    str: string[];
}

export interface PreviewGlyph {
    w: number;
    d: string;
}

export interface LanguagesPreviews {
    glyphs: Record<string, PreviewGlyph>;
    connSvg: Record<string, string>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseCatalog(raw: unknown): LanguagesCatalog {
    if (!isRecord(raw) || !isRecord(raw.langs) || !Array.isArray(raw.str)) {
        throw new Error('Invalid languages catalog payload');
    }
    const keys: ScriptDataKey[] = ['Latn', 'Cyrl', 'Grek', 'Arab'];
    const langs = {} as Record<ScriptDataKey, LanguageEntry[]>;
    for (const key of keys) {
        const list = raw.langs[key];
        langs[key] = Array.isArray(list) ? (list as LanguageEntry[]) : [];
    }
    return {
        langs,
        str: raw.str.map((item) => String(item))
    };
}

function parsePreviews(raw: unknown): LanguagesPreviews {
    if (!isRecord(raw) || !isRecord(raw.glyphs) || !isRecord(raw.connSvg)) {
        throw new Error('Invalid languages previews payload');
    }
    return {
        glyphs: raw.glyphs as Record<string, PreviewGlyph>,
        connSvg: raw.connSvg as Record<string, string>
    };
}

function createCachedJsonLoader<T>(
    filename: string,
    parse: (raw: unknown) => T
): { load: () => Promise<T>; getCached: () => T | null } {
    let cached: T | null = null;
    let inflight: Promise<T> | null = null;
    return {
        getCached: () => cached,
        load: () => {
            if (cached) return Promise.resolve(cached);
            if (!inflight) {
                inflight = fetch(`data/${filename}`)
                    .then((response) => {
                        if (!response.ok) {
                            throw new Error(
                                `Could not load ${filename} (${response.status})`
                            );
                        }
                        return response.json();
                    })
                    .then((raw) => {
                        const parsed = parse(raw);
                        cached = parsed;
                        return parsed;
                    })
                    .catch((error) => {
                        inflight = null;
                        throw error;
                    });
            }
            return inflight;
        }
    };
}

const catalogLoader = createCachedJsonLoader(
    'languages-catalog.json',
    parseCatalog
);
const previewsLoader = createCachedJsonLoader(
    'languages-previews.json',
    parsePreviews
);

export const getCachedLanguagesCatalog = catalogLoader.getCached;
export const loadLanguagesCatalog = catalogLoader.load;
export const loadLanguagesPreviews = previewsLoader.load;
