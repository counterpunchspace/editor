import { Logger } from './logger';

const console = new Logger('GlyphData');

const GLYPH_DATA_URL = '/data/glyph-data.json.gz';

/** Raise it when the fields of `GlyphDataIndex` change their meaning. */
const CATALOG_FORMAT = 1;

/** Hex digits from a codepoint query, without the leading zeros in `U+08A8`. */
export function codepointQuery(normalized: string): string {
    const hex = normalized.replace(/^(?:u\+|0x)/, '');
    if (!/^[0-9a-f]+$/.test(hex)) {
        return hex;
    }
    return hex.replace(/^0+/, '') || '0';
}

/** Readable names of Unicode general categories. */
export const GENERAL_CATEGORY_LABELS: Record<string, string> = {
    Lu: 'Uppercase Letter',
    Ll: 'Lowercase Letter',
    Lt: 'Titlecase Letter',
    Lm: 'Modifier Letter',
    Lo: 'Other Letter',
    Mn: 'Nonspacing Mark',
    Mc: 'Spacing Mark',
    Me: 'Enclosing Mark',
    Nd: 'Decimal Number',
    Nl: 'Letter Number',
    No: 'Other Number',
    Pc: 'Connector Punctuation',
    Pd: 'Dash Punctuation',
    Ps: 'Open Punctuation',
    Pe: 'Close Punctuation',
    Pi: 'Initial Punctuation',
    Pf: 'Final Punctuation',
    Po: 'Other Punctuation',
    Sm: 'Math Symbol',
    Sc: 'Currency Symbol',
    Sk: 'Modifier Symbol',
    So: 'Other Symbol',
    Zs: 'Space Separator',
    Zl: 'Line Separator',
    Zp: 'Paragraph Separator',
    Cc: 'Control',
    Cf: 'Format Control',
    Cs: 'Surrogate',
    Co: 'Private Use',
    Cn: 'Unassigned'
};

export interface GlyphData {
    codepoint: number;
    glyph_name: string;
    name: string;
    general_category: string;
    category?: string;
    script: string;
    script_extensions?: string | string[];
    block?: string;
    age?: string;
    joining_type?: string;
    joining_group?: string;
    decomposition?: string;
    combining_class?: string;
    bidi_class?: string;
    decimal?: string;
    digit?: string;
    numeric?: string;
    mirrored?: string;
    unicode_1_name?: string;
    iso_comment?: string;
    uppercase?: string;
    lowercase?: string;
    titlecase?: string;
    name_aliases?: Array<[string, string] | string[]>;
}

export interface GlyphDataSearchResult extends GlyphData {
    character: string;
}

type SparseGlyphDataExtras = Partial<
    Pick<
        GlyphData,
        | 'decomposition'
        | 'decimal'
        | 'digit'
        | 'numeric'
        | 'unicode_1_name'
        | 'iso_comment'
        | 'uppercase'
        | 'lowercase'
        | 'titlecase'
        | 'script_extensions'
        | 'name_aliases'
    >
>;

type OptionalInternedField =
    | 'block'
    | 'age'
    | 'bidi_class'
    | 'combining_class'
    | 'mirrored'
    | 'joining_type'
    | 'joining_group';

const INTERNED_COLUMNS = [
    [
        'category',
        Uint8Array,
        (r: GlyphData) => r.general_category || r.category
    ],
    ['script', Uint8Array, (r: GlyphData) => r.script],
    ['block', Uint16Array, (r: GlyphData) => r.block, 'block'],
    ['age', Uint8Array, (r: GlyphData) => r.age, 'age'],
    ['bidi', Uint8Array, (r: GlyphData) => r.bidi_class, 'bidi_class'],
    [
        'combining',
        Uint8Array,
        (r: GlyphData) => r.combining_class,
        'combining_class'
    ],
    ['mirrored', Uint8Array, (r: GlyphData) => r.mirrored, 'mirrored'],
    [
        'joiningType',
        Uint8Array,
        (r: GlyphData) => r.joining_type,
        'joining_type'
    ],
    [
        'joiningGroup',
        Uint8Array,
        (r: GlyphData) => r.joining_group,
        'joining_group'
    ]
] as const;

type InternedColumnKey = (typeof INTERNED_COLUMNS)[number][0];

interface InternedColumn {
    table: string[];
    ids: Uint8Array | Uint16Array;
}

const SPARSE_STRING_EXTRA_KEYS = [
    'decomposition',
    'decimal',
    'digit',
    'numeric',
    'unicode_1_name',
    'iso_comment',
    'uppercase',
    'lowercase',
    'titlecase'
] as const;

function createEmptyInternedColumns(): Record<
    InternedColumnKey,
    InternedColumn
> {
    const columns = {} as Record<InternedColumnKey, InternedColumn>;
    for (const [key, ArrayCtor] of INTERNED_COLUMNS) {
        columns[key] = { table: [''], ids: new ArrayCtor(0) };
    }
    return columns;
}

/**
 * Finds a record by one of its fields, like a Map from the field to the
 * record’s place, but in an eighth of the memory: every window has its own
 * tables for the whole catalog. Of records with the same field the last counts.
 */
class RecordTable {
    /** The record’s place plus one; 0 is free. At most half are taken. */
    private slots: Uint16Array | Uint32Array;

    constructor(count: number) {
        const size = 2 ** Math.ceil(Math.log2(count * 2 + 2));
        this.slots =
            count < 0xffff ? new Uint16Array(size) : new Uint32Array(size);
    }

    copyFrom(other: RecordTable): void {
        this.slots = copyOfColumn(other.slots);
    }

    find(hash: number, isIt: (index: number) => boolean): number | undefined {
        const index = this.slots[this.slotOf(hash, isIt)]! - 1;
        return index < 0 ? undefined : index;
    }

    add(hash: number, index: number, isSame: (other: number) => boolean): void {
        this.slots[this.slotOf(hash, isSame)] = index + 1;
    }

    /** The slot of the record that `isIt` accepts, or the free one for it. */
    private slotOf(hash: number, isIt: (index: number) => boolean): number {
        const last = this.slots.length - 1;
        let slot = hash & last;
        while (this.slots[slot] && !isIt(this.slots[slot]! - 1))
            slot = (slot + 1) & last;
        return slot;
    }
}

/** A copy that belongs to this window, also when `column` is another’s. */
function copyOfColumn<
    T extends Int32Array | Uint8Array | Uint16Array | Uint32Array
>(column: T): T {
    // Another window’s array is no instance of this window’s classes.
    const name = column[Symbol.toStringTag] as 'Uint8Array';
    return new globalThis[name](column) as T;
}

function hashOfName(name: string): number {
    let hash = 0x811c9dc5;
    for (let at = 0; at < name.length; at += 1)
        hash = Math.imul(hash ^ name.charCodeAt(at), 0x01000193);
    return hash ^ (hash >>> 15);
}

/**
 * Loads the build-time Glyph Data JSON once and keeps a compact columnar
 * JavaScript search index for Add Glyphs and Glyph.glyphData lookups.
 */
export class GlyphDataIndex {
    readonly format = CATALOG_FORMAT;
    private count = 0;
    private codepoints = new Int32Array(0);
    private glyphNamesBlob = '';
    private glyphNameOffsets = new Uint32Array(1);
    private unicodeNamesBlob = '';
    private unicodeNameOffsets = new Uint32Array(0);
    private interned = createEmptyInternedColumns();
    private sparseExtrasBlob = '';
    private sparseExtraStarts = new Int32Array(0);
    private sparseExtraLengths = new Uint16Array(0);
    private byCodepoint = new RecordTable(0);
    private byName = new RecordTable(0);
    private scriptBySuffix: Map<string, string> | null = null;
    private readyPromise: Promise<void> | null = null;

    isReady(): boolean {
        return this.count > 0;
    }

    async ensureReady(): Promise<void> {
        if (this.isReady()) {
            return;
        }
        if (!this.readyPromise) {
            this.readyPromise = this.load().catch((error) => {
                this.readyPromise = null;
                throw error;
            });
        }
        return this.readyPromise;
    }

    getGlyphDataForUnicode(
        codepoints: readonly number[] | undefined
    ): GlyphDataSearchResult | undefined {
        if (!codepoints || codepoints.length !== 1) {
            return undefined;
        }
        const index = this.byCodepoint.find(
            codepoints[0]!,
            (i) => this.codepoints[i] === codepoints[0]
        );
        return index === undefined ? undefined : this.materialize(index);
    }

    getGlyphDataForName(name: string): GlyphDataSearchResult | undefined {
        const index = this.byName.find(
            hashOfName(name),
            (i) =>
                this.glyphNameOffsets[i + 1]! - this.glyphNameOffsets[i]! ===
                    name.length &&
                this.glyphNamesBlob.startsWith(name, this.glyphNameOffsets[i])
        );
        return index === undefined ? undefined : this.materialize(index);
    }

    /**
     * The writing script a glyph name suffix such as `ar` in `alef-ar`
     * stands for, learned from the catalog's own glyph names: a suffix
     * counts when at least 90% of its catalog glyphs share one writing
     * script other than Common or Inherited.
     */
    scriptForNameSuffix(suffix: string): string | undefined {
        if (!this.scriptBySuffix) {
            const counts = new Map<string, Map<string, number>>();
            for (let i = 0; i < this.count; i++) {
                const script = this.internedValue('script', i);
                if (!script || script === 'Common' || script === 'Inherited') {
                    continue;
                }
                const baseName = this.glyphNameAt(i).split('.', 1)[0] || '';
                const dash = baseName.lastIndexOf('-');
                if (dash <= 0) continue;
                const key = baseName.slice(dash + 1);
                const perScript = counts.get(key) ?? new Map<string, number>();
                perScript.set(script, (perScript.get(script) ?? 0) + 1);
                counts.set(key, perScript);
            }
            this.scriptBySuffix = new Map();
            for (const [key, perScript] of counts) {
                let total = 0;
                let best = '';
                let bestCount = 0;
                for (const [script, count] of perScript) {
                    total += count;
                    if (count > bestCount) {
                        best = script;
                        bestCount = count;
                    }
                }
                if (bestCount >= total * 0.9) {
                    this.scriptBySuffix.set(key, best);
                }
            }
        }
        return this.scriptBySuffix.get(suffix);
    }

    search(query: string, limit = 150): GlyphDataSearchResult[] {
        const normalized = query.trim().toLowerCase();
        if (!normalized) {
            const end = Math.min(limit, this.count);
            const results: GlyphDataSearchResult[] = new Array(end);
            for (let i = 0; i < end; i++) {
                results[i] = this.materialize(i);
            }
            return results;
        }

        const hex = codepointQuery(normalized);
        const queryWords = normalized.split(/\s+/).filter(Boolean);
        const suffixSegment = normalized.startsWith('-')
            ? normalized
            : undefined;
        const querySingleCodepoint =
            Array.from(query).length === 1 ? query.codePointAt(0) : undefined;
        const results: Array<{ index: number; score: number }> = [];
        for (let i = 0; i < this.count; i++) {
            const cp = this.codepoints[i]!;
            const codepoint = cp.toString(16).toLowerCase();
            const name = this.glyphNameAt(i).toLowerCase();
            const unicodeName = this.unicodeNamesBlob
                .slice(
                    this.unicodeNameOffsets[i]!,
                    this.unicodeNameOffsets[i + 1]!
                )
                .toLowerCase();
            let score = 0;
            if (name === normalized || codepoint === hex) {
                score = 4;
            } else if (
                suffixSegment &&
                (name.endsWith(suffixSegment) ||
                    name.includes(`${suffixSegment}.`))
            ) {
                score = 3;
            } else if (
                name.startsWith(normalized) ||
                codepoint.startsWith(hex)
            ) {
                score = 3;
            } else if (
                queryWords.every((queryWord) =>
                    unicodeName
                        .split(/\s+/)
                        .some((word) => word.startsWith(queryWord))
                )
            ) {
                score = 2;
            } else if (
                name.includes(normalized) ||
                unicodeName.includes(normalized) ||
                (querySingleCodepoint !== undefined &&
                    cp === querySingleCodepoint &&
                    characterForCodepoint(cp) === query)
            ) {
                score = 1;
            }
            if (score) {
                results.push({ index: i, score });
            }
        }

        return results
            .sort(
                (left, right) =>
                    right.score - left.score ||
                    this.glyphNameAt(left.index).localeCompare(
                        this.glyphNameAt(right.index)
                    ) ||
                    this.codepoints[left.index]! - this.codepoints[right.index]!
            )
            .slice(0, limit)
            .map(({ index }) => this.materialize(index));
    }

    /** Test helper: replace the index with an in-memory catalog. */
    loadRecordsForTests(records: GlyphData[]): void {
        this.applyRecords(records);
        this.readyPromise = Promise.resolve();
    }

    /** Test helper: clear the index so ensureReady() reloads. */
    resetForTests(): void {
        this.applyRecords([]);
        this.readyPromise = null;
    }

    private glyphNameAt(index: number): string {
        return this.glyphNamesBlob.slice(
            this.glyphNameOffsets[index]!,
            this.glyphNameOffsets[index + 1]!
        );
    }

    private internedValue(key: InternedColumnKey, index: number): string {
        const col = this.interned[key];
        return col.table[col.ids[index]!]!;
    }

    private materialize(index: number): GlyphDataSearchResult {
        const codepoint = this.codepoints[index]!;
        const record: GlyphDataSearchResult = {
            codepoint,
            glyph_name: this.glyphNameAt(index),
            name: this.unicodeNamesBlob.slice(
                this.unicodeNameOffsets[index]!,
                this.unicodeNameOffsets[index + 1]!
            ),
            general_category: this.internedValue('category', index),
            script: this.internedValue('script', index),
            character: characterForCodepoint(codepoint)
        };
        for (const spec of INTERNED_COLUMNS) {
            const optionalField: OptionalInternedField | undefined = spec[3];
            if (!optionalField) continue;
            const value = this.internedValue(spec[0], index);
            if (value) record[optionalField] = value;
        }
        const extraLen = this.sparseExtraLengths[index]!;
        if (extraLen > 0) {
            const extraStart = this.sparseExtraStarts[index]!;
            Object.assign(
                record,
                JSON.parse(
                    this.sparseExtrasBlob.slice(
                        extraStart,
                        extraStart + extraLen
                    )
                ) as SparseGlyphDataExtras
            );
        }
        return record;
    }

    /**
     * Takes the catalog of the window that opened this one, if it has it. Both
     * run in one process, so the long strings of names exist only once. Only
     * strings are shared: an object would keep a closed window in memory.
     */
    private takeFromOpener(): boolean {
        let other: GlyphDataIndex | undefined;
        try {
            other = (window.opener as Window | null)?.glyphDataIndex;
            if (other?.format !== CATALOG_FORMAT || !other.isReady())
                return false;
        } catch {
            return false; // a page of another site
        }
        this.codepoints = copyOfColumn(other.codepoints);
        this.glyphNamesBlob = other.glyphNamesBlob;
        this.glyphNameOffsets = copyOfColumn(other.glyphNameOffsets);
        this.unicodeNamesBlob = other.unicodeNamesBlob;
        this.unicodeNameOffsets = copyOfColumn(other.unicodeNameOffsets);
        for (const [key] of INTERNED_COLUMNS) {
            const { table, ids } = other.interned[key];
            this.interned[key] = { table: [...table], ids: copyOfColumn(ids) };
        }
        this.sparseExtrasBlob = other.sparseExtrasBlob;
        this.sparseExtraStarts = copyOfColumn(other.sparseExtraStarts);
        this.sparseExtraLengths = copyOfColumn(other.sparseExtraLengths);
        this.byCodepoint.copyFrom(other.byCodepoint);
        this.byName.copyFrom(other.byName);
        this.scriptBySuffix = null;
        this.count = other.count;
        return true;
    }

    private async load(): Promise<void> {
        if (this.takeFromOpener()) return;
        const response = await fetch(GLYPH_DATA_URL);
        if (!response.ok) {
            throw new Error(
                `Unable to load Glyph Data catalog (${response.status}).`
            );
        }
        const records = JSON.parse(
            await decompressGzipResponse(response)
        ) as GlyphData[];
        this.applyRecords(records);
        console.log(`Loaded ${this.count} Glyph Data records.`);
    }

    private applyRecords(records: GlyphData[]): void {
        const n = records.length;
        const codepoints = new Int32Array(n);
        const glyphNames = records.map((record) => record.glyph_name);
        const glyphNameOffsets = new Uint32Array(n + 1);
        let glyphNameCursor = 0;
        const unicodeNameParts: string[] = new Array(n);
        const unicodeNameOffsets = new Uint32Array(n + 1);
        let unicodeNameCursor = 0;

        const builders = INTERNED_COLUMNS.map(([key, ArrayCtor, read]) => ({
            key,
            read,
            table: [''],
            map: new Map<string, number>([['', 0]]),
            ids: new ArrayCtor(n)
        }));
        const sparseExtraParts: string[] = [];
        const sparseExtraStarts = new Int32Array(n);
        const sparseExtraLengths = new Uint16Array(n);
        let sparseExtraCursor = 0;
        const byCodepoint = new RecordTable(n);
        const byName = new RecordTable(n);

        for (let i = 0; i < n; i++) {
            const record = records[i]!;
            codepoints[i] = record.codepoint;
            glyphNameOffsets[i] = glyphNameCursor;
            glyphNameCursor += record.glyph_name.length;
            const uname = record.name || '';
            unicodeNameParts[i] = uname;
            unicodeNameOffsets[i] = unicodeNameCursor;
            unicodeNameCursor += uname.length;
            for (const b of builders) {
                const value = b.read(record) || '';
                let id = b.map.get(value);
                if (id === undefined) {
                    id = b.table.length;
                    b.table.push(value);
                    b.map.set(value, id);
                }
                b.ids[i] = id;
            }

            const extra: SparseGlyphDataExtras = {};
            let hasExtra = false;
            for (const key of SPARSE_STRING_EXTRA_KEYS) {
                const value = record[key];
                if (value) {
                    extra[key] = value;
                    hasExtra = true;
                }
            }
            if (
                Array.isArray(record.script_extensions)
                    ? record.script_extensions.length > 0
                    : Boolean(record.script_extensions)
            ) {
                extra.script_extensions = record.script_extensions;
                hasExtra = true;
            }
            if (record.name_aliases && record.name_aliases.length > 0) {
                extra.name_aliases = record.name_aliases;
                hasExtra = true;
            }
            if (hasExtra) {
                const json = JSON.stringify(extra);
                sparseExtraParts.push(json);
                sparseExtraStarts[i] = sparseExtraCursor;
                sparseExtraLengths[i] = json.length;
                sparseExtraCursor += json.length;
            }

            byCodepoint.add(
                record.codepoint,
                i,
                (other) => codepoints[other] === record.codepoint
            );
            byName.add(
                hashOfName(record.glyph_name),
                i,
                (other) => glyphNames[other] === record.glyph_name
            );
        }
        glyphNameOffsets[n] = glyphNameCursor;
        unicodeNameOffsets[n] = unicodeNameCursor;

        const interned = {} as Record<InternedColumnKey, InternedColumn>;
        for (const b of builders) {
            interned[b.key] = { table: b.table, ids: b.ids };
        }

        this.count = n;
        this.codepoints = codepoints;
        this.glyphNamesBlob = glyphNames.join('');
        this.glyphNameOffsets = glyphNameOffsets;
        this.unicodeNamesBlob = unicodeNameParts.join('');
        this.unicodeNameOffsets = unicodeNameOffsets;
        this.interned = interned;
        this.sparseExtrasBlob = sparseExtraParts.join('');
        this.sparseExtraStarts = sparseExtraStarts;
        this.sparseExtraLengths = sparseExtraLengths;
        this.byCodepoint = byCodepoint;
        this.byName = byName;
        this.scriptBySuffix = null;
    }
}

function characterForCodepoint(codepoint: number): string {
    return codepoint >= 0x20 && codepoint !== 0x7f && codepoint <= 0x10ffff
        ? String.fromCodePoint(codepoint)
        : '';
}

export async function decompressGzipResponse(
    response: Response,
    label = 'Glyph Data'
): Promise<string> {
    if (typeof DecompressionStream === 'undefined') {
        throw new Error('Gzip DecompressionStream is not available.');
    }
    if (!response.body) {
        throw new Error(`${label} response has no body.`);
    }
    const stream = response.body.pipeThrough(new DecompressionStream('gzip'));
    return new Response(stream).text();
}

// Bootstrap and the rebuild-composition chunk each evaluate this module.
// Reuse the first index so a second copy does not replace a loaded catalog
// with an empty one and report "no recipe".
const glyphDataHolder = globalThis as { glyphDataIndex?: GlyphDataIndex };
const createdGlyphDataIndex = !glyphDataHolder.glyphDataIndex;
if (createdGlyphDataIndex) {
    glyphDataHolder.glyphDataIndex = new GlyphDataIndex();
}
export const glyphDataIndex = glyphDataHolder.glyphDataIndex!;

// Static catalog — warm eagerly at boot in compact columnar form (no Pyodide).
// Skip in Jest where `fetch` is unset unless a test mocks it.
if (
    createdGlyphDataIndex &&
    typeof window !== 'undefined' &&
    typeof fetch === 'function'
) {
    void glyphDataIndex
        .ensureReady()
        .catch((error) =>
            console.warn('Glyph Data will be retried when opened.', error)
        );
}
