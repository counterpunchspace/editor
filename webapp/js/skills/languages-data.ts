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

let catalogPromise: Promise<LanguagesCatalog> | null = null;
let cachedCatalog: LanguagesCatalog | null = null;
let previewsPromise: Promise<LanguagesPreviews> | null = null;
let cachedPreviews: LanguagesPreviews | null = null;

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

export function getCachedLanguagesCatalog(): LanguagesCatalog | null {
    return cachedCatalog;
}

export function setLanguagesCatalogForTest(
    catalog: LanguagesCatalog | null
): void {
    cachedCatalog = catalog;
    catalogPromise = catalog ? Promise.resolve(catalog) : null;
}

export function loadLanguagesCatalog(): Promise<LanguagesCatalog> {
    if (cachedCatalog) {
        return Promise.resolve(cachedCatalog);
    }
    if (!catalogPromise) {
        catalogPromise = fetch('data/languages-catalog.json')
            .then((response) => {
                if (!response.ok) {
                    throw new Error(
                        `Could not load languages-catalog.json (${response.status})`
                    );
                }
                return response.json();
            })
            .then((raw) => {
                const parsed = parseCatalog(raw);
                cachedCatalog = parsed;
                return parsed;
            })
            .catch((error) => {
                catalogPromise = null;
                throw error;
            });
    }
    return catalogPromise;
}

export function loadLanguagesPreviews(): Promise<LanguagesPreviews> {
    if (cachedPreviews) {
        return Promise.resolve(cachedPreviews);
    }
    if (!previewsPromise) {
        previewsPromise = fetch('data/languages-previews.json')
            .then((response) => {
                if (!response.ok) {
                    throw new Error(
                        `Could not load languages-previews.json (${response.status})`
                    );
                }
                return response.json();
            })
            .then((raw) => {
                const parsed = parsePreviews(raw);
                cachedPreviews = parsed;
                return parsed;
            })
            .catch((error) => {
                previewsPromise = null;
                throw error;
            });
    }
    return previewsPromise;
}
