import type { Station } from './babelfont-model';
import { flattenKerningMap } from './delete-glyphs-preflight';
import { getRustDocBackend, getRustDocHandle } from './rust-doc-store';

export type KerningRow = Map<string, number> | Record<string, number>;
export type KerningContainer =
    Map<string, KerningRow | number> | Record<string, KerningRow | number>;

/** Kerning is stored as i16 in Rust and Python, so a fraction would not load. */
export function toStoredKerningValue(value: number): number {
    if (typeof value !== 'number' || Number.isNaN(value))
        throw new Error('A kerning value must be a number.');
    // `+ 0` turns -0 into 0.
    return Math.max(-32768, Math.min(32767, Math.round(value))) + 0;
}

export function isKerningRow(
    value: KerningRow | number | null | undefined
): value is KerningRow {
    return value instanceof Map || (!!value && typeof value === 'object');
}

export function getFlatKerningPairKey(
    firstKey: string,
    secondKey: string
): string {
    return `${firstKey}:${secondKey}`;
}

function getFlatKerningPairValue(
    kerning: KerningContainer,
    firstKey: string,
    secondKey: string
): number | null {
    const flatKey = getFlatKerningPairKey(firstKey, secondKey);

    if (kerning instanceof Map) {
        const value = kerning.get(flatKey);
        return typeof value === 'number' ? value : null;
    }

    const value = kerning[flatKey];
    return typeof value === 'number' ? value : null;
}

function readKerningRowValue(
    row: number | KerningRow | null | undefined,
    secondKey: string
): number | null {
    if (!isKerningRow(row)) {
        return null;
    }
    const value = row instanceof Map ? row.get(secondKey) : row[secondKey];
    return typeof value === 'number' ? value : null;
}

export function getKerningPairValue(
    kerning: KerningContainer | undefined,
    firstKey: string,
    secondKey: string
): number | null {
    if (!kerning) {
        return null;
    }

    const flatValue = getFlatKerningPairValue(kerning, firstKey, secondKey);
    if (flatValue !== null) {
        return flatValue;
    }

    const row =
        kerning instanceof Map ? kerning.get(firstKey) : kerning[firstKey];
    return readKerningRowValue(row, secondKey);
}

export type OrderedKerningPair = {
    firstKey: string;
    secondKey: string;
    pairKey: string;
};

export function getOrderedKerningPairKey(
    firstKey: string,
    secondKey: string
): string {
    return `${firstKey}\u0000${secondKey}`;
}

export function collectKerningGroupMemberships(
    groups: Record<string, string[]> | undefined,
    glyphName: string | null
): string[] {
    if (!groups || !glyphName) {
        return [];
    }

    const memberships: string[] = [];
    for (const [groupName, members] of Object.entries(groups)) {
        if (!Array.isArray(members) || !members.includes(glyphName)) {
            continue;
        }
        memberships.push(groupName);
    }

    memberships.sort((left, right) => left.localeCompare(right));
    return memberships;
}

/**
 * The group list a pair operand kerns with, as the LKG / RKG labels name
 * it: in a left-to-right pair the first glyph its right group
 * (first_kern_groups) and the second its left group (second_kern_groups);
 * in a right-to-left pair, read from the right, the first glyph its left
 * group and the second its right group (Glyphs, glyphsLib).
 */
export function kerningGroupListSide(
    pairSide: 'first' | 'second',
    isRTL: boolean
): 'first' | 'second' {
    return (pairSide === 'first') !== isRTL ? 'first' : 'second';
}

/** The kerning groups a pair operand kerns with (see kerningGroupListSide). */
export function collectOperandKerningGroupMemberships(
    font:
        | {
              first_kern_groups?: Record<string, string[]> | null;
              second_kern_groups?: Record<string, string[]> | null;
          }
        | null
        | undefined,
    glyphName: string | null,
    pairSide: 'first' | 'second',
    isRTL: boolean
): string[] {
    if (!font || !glyphName) {
        return [];
    }
    const groups =
        kerningGroupListSide(pairSide, isRTL) === 'first'
            ? font.first_kern_groups
            : font.second_kern_groups;
    return collectKerningGroupMemberships(groups ?? undefined, glyphName);
}

/**
 * Glyph-vs-class precedence for resolving which kerning rule applies:
 * glyph–glyph, glyph–group, group–glyph, then group–group.
 */
export function buildOrderedKerningPairs(
    firstKeys: string[],
    secondKeys: string[]
): OrderedKerningPair[] {
    const glyphFirstKeys = firstKeys.filter((key) => !key.startsWith('@'));
    const groupFirstKeys = firstKeys.filter((key) => key.startsWith('@'));
    const glyphSecondKeys = secondKeys.filter((key) => !key.startsWith('@'));
    const groupSecondKeys = secondKeys.filter((key) => key.startsWith('@'));
    const orderedPairs: OrderedKerningPair[] = [];
    const seenPairKeys = new Set<string>();

    const appendPairs = (
        currentFirstKeys: string[],
        currentSecondKeys: string[]
    ) => {
        for (const firstKey of currentFirstKeys) {
            for (const secondKey of currentSecondKeys) {
                const pairKey = getOrderedKerningPairKey(firstKey, secondKey);
                if (seenPairKeys.has(pairKey)) {
                    continue;
                }
                seenPairKeys.add(pairKey);
                orderedPairs.push({ firstKey, secondKey, pairKey });
            }
        }
    };

    appendPairs(glyphFirstKeys, glyphSecondKeys);
    appendPairs(glyphFirstKeys, groupSecondKeys);
    appendPairs(groupFirstKeys, glyphSecondKeys);
    appendPairs(groupFirstKeys, groupSecondKeys);

    return orderedPairs;
}

/**
 * Pick the winning kerning value for a glyph pair as the compiled font
 * does: the first defined pair in precedence order, so an explicit 0 is an
 * exception that cancels group kerning.
 */
export function resolvePreferredKerningPairValue(
    kerning: KerningContainer | undefined,
    firstKeys: string[],
    secondKeys: string[]
): number | null {
    if (!kerning) {
        return null;
    }

    const preferredPairs = buildOrderedKerningPairs(firstKeys, secondKeys);
    for (const { firstKey, secondKey } of preferredPairs) {
        const value = getKerningPairValue(kerning, firstKey, secondKey);
        if (value !== null) {
            return value;
        }
    }

    return null;
}

/**
 * Resolve effective LTR or RTL kerning for a glyph pair on a RustDoc-backed font
 * using the canonical Rust 4-tier multi-group resolver (`metrics::kerning::resolve_kerning`).
 */
export function resolveFontKerningPair(
    font: unknown,
    stationId: string,
    firstGlyph: string,
    secondGlyph: string,
    isRTL: boolean = false
): number | null {
    const handle =
        typeof font === 'object' && font !== null
            ? ((font as { _docHandle?: number })._docHandle ??
              getRustDocHandle(font))
            : null;
    if (typeof handle === 'number' && handle > 0) {
        const wasm = getRustDocBackend();
        if (typeof wasm.doc_resolve_kerning_pair === 'function') {
            const val = wasm.doc_resolve_kerning_pair(
                handle,
                stationId,
                firstGlyph,
                secondGlyph,
                isRTL
            );
            return Number.isNaN(val) ? null : val;
        }
    }
    return null;
}

type KerningLigatureRebuildHost = {
    parent?: () => unknown;
    rebuildAutomaticCompositesForKerningPair?: (
        firstKey: string,
        secondKey: string,
        options?: { stationId?: string }
    ) => Set<string>;
};

function rebuildAutomaticLigaturesAfterKerningPair(
    station: Station,
    firstKey: string,
    secondKey: string,
    isRTL: boolean
): void {
    if (isRTL) {
        return;
    }
    const parent = (station as KerningLigatureRebuildHost).parent?.();
    const host = parent as KerningLigatureRebuildHost | undefined;
    host?.rebuildAutomaticCompositesForKerningPair?.(
        firstKey,
        secondKey,
        station.id ? { stationId: station.id } : undefined
    );
}

export function setKerningPairValueOnStation(
    station: Station,
    firstKey: string,
    secondKey: string,
    nextValue: number | null,
    isRTL: boolean = false
): void {
    const flatKey = getFlatKerningPairKey(firstKey, secondKey);
    const liveKerning = isRTL ? station.kerning_rtl : station.kerning;
    if (
        liveKerning &&
        typeof liveKerning === 'object' &&
        !(liveKerning instanceof Map)
    ) {
        // Both directions are stored flat per station: change just this
        // pair, so the edit (and its undo and sync packet) is one key,
        // not the whole map.
        if (nextValue === null) {
            delete liveKerning[flatKey];
        } else {
            liveKerning[flatKey] = nextValue;
        }
    } else {
        const nextKerning = flattenKerningMap(
            isRTL ? station.kerning_rtl : station.kerning
        );
        if (nextValue === null) {
            delete nextKerning[flatKey];
        } else {
            nextKerning[flatKey] = nextValue;
        }
        if (isRTL) {
            station.kerning_rtl = nextKerning;
        } else {
            station.kerning = nextKerning;
        }
    }
    rebuildAutomaticLigaturesAfterKerningPair(
        station,
        firstKey,
        secondKey,
        isRTL
    );
}

export function getStationDisplayLabel(station: Station): string {
    const name = station.name;
    if (typeof name === 'string') {
        return name;
    }
    if (name && typeof name === 'object') {
        return String(
            (name as { dflt?: string; en?: string }).dflt ||
                (name as { en?: string }).en ||
                Object.values(name)[0] ||
                station.id
        );
    }
    return station.id;
}
