/**
 * Remote cloud updates that land while Python is running also change the live
 * font. Fold those paths into the pre-Python snapshot so the post-Python diff
 * records only what the script changed.
 */

import { getPathSegments } from './change-log';

function segmentsOf(path: string): string[] {
    if (path.includes('/') && !path.startsWith('glyphs.')) {
        return path.split('/').filter((segment) => segment.length > 0);
    }
    return getPathSegments(path);
}

function findKeyedArrayIndex(items: unknown[], segment: string): number {
    return items.findIndex(
        (item) =>
            !!item &&
            typeof item === 'object' &&
            ((item as { name?: unknown }).name === segment ||
                (item as { id?: unknown }).id === segment)
    );
}

function parseArrayIndex(segment: string, length: number): number {
    const index = Number(segment);
    if (
        Number.isInteger(index) &&
        String(index) === segment &&
        index >= 0 &&
        index < length
    ) {
        return index;
    }
    return -1;
}

function child(
    current: unknown,
    segment: string
): { found: boolean; value: unknown } {
    if (Array.isArray(current)) {
        const keyedIndex = findKeyedArrayIndex(current, segment);
        if (keyedIndex >= 0) return { found: true, value: current[keyedIndex] };
        const index = parseArrayIndex(segment, current.length);
        if (index >= 0) {
            return { found: true, value: current[index] };
        }
        return { found: false, value: undefined };
    }
    if (!current || typeof current !== 'object') {
        return { found: false, value: undefined };
    }
    if (!Object.prototype.hasOwnProperty.call(current, segment)) {
        return { found: false, value: undefined };
    }
    return {
        found: true,
        value: (current as Record<string, unknown>)[segment]
    };
}

function readPath(
    root: unknown,
    segments: string[]
): {
    found: boolean;
    value: unknown;
} {
    let current = root;
    for (const segment of segments) {
        const next = child(current, segment);
        if (!next.found) return next;
        current = next.value;
    }
    return { found: true, value: current };
}

function writePath(root: unknown, segments: string[], value: unknown): boolean {
    if (!segments.length) return false;
    let current = root;
    for (let index = 0; index < segments.length - 1; index += 1) {
        const next = child(current, segments[index]);
        if (!next.found || !next.value || typeof next.value !== 'object') {
            return false;
        }
        current = next.value;
    }
    const leaf = segments[segments.length - 1];
    if (Array.isArray(current)) {
        const keyedIndex = findKeyedArrayIndex(current, leaf);
        if (keyedIndex >= 0) {
            current[keyedIndex] = value;
            return true;
        }
        const index = parseArrayIndex(leaf, current.length);
        if (index >= 0) {
            current[index] = value;
            return true;
        }
        if (parseArrayIndex(leaf, current.length + 1) === current.length) {
            current.push(value);
            return true;
        }
        if (
            value &&
            typeof value === 'object' &&
            ((value as { name?: unknown }).name === leaf ||
                (value as { id?: unknown }).id === leaf)
        ) {
            current.push(value);
            return true;
        }
        return false;
    }
    if (!current || typeof current !== 'object') return false;
    (current as Record<string, unknown>)[leaf] = value;
    return true;
}

function deletePath(root: unknown, segments: string[]): boolean {
    if (!segments.length || !root || typeof root !== 'object') return false;
    let current: unknown = root;
    for (let index = 0; index < segments.length - 1; index += 1) {
        const next = child(current, segments[index]);
        if (!next.found) return false;
        current = next.value;
    }
    const leaf = segments[segments.length - 1];
    if (Array.isArray(current)) {
        const keyedIndex = findKeyedArrayIndex(current, leaf);
        if (keyedIndex >= 0) {
            current.splice(keyedIndex, 1);
            return true;
        }
        const index = parseArrayIndex(leaf, current.length);
        if (index >= 0) {
            current.splice(index, 1);
            return true;
        }
        return false;
    }
    if (!current || typeof current !== 'object') return false;
    if (!Object.prototype.hasOwnProperty.call(current, leaf)) return false;
    delete (current as Record<string, unknown>)[leaf];
    return true;
}

export function rebasePythonExecutionBaselineInPlace(
    before: Record<string, unknown>,
    fontJson: unknown,
    paths: string[]
): 'unchanged' | 'updated' | 'replace-all' {
    if (!paths.length || !fontJson || typeof fontJson !== 'object') {
        return 'unchanged';
    }
    const topLevelKeys = new Set<string>();
    const glyphNames = new Set<string>();
    for (const path of paths) {
        const segments = segmentsOf(path);
        if (!segments.length) {
            return 'replace-all';
        }
        if (segments[0] === 'glyphs' && segments.length >= 2) {
            glyphNames.add(segments[1]);
        } else {
            topLevelKeys.add(segments[0]);
        }
    }
    let changed = false;
    for (const key of topLevelKeys) {
        const source = readPath(fontJson, [key]);
        if (source.found) {
            const cloned = JSON.parse(JSON.stringify(source.value));
            changed = writePath(before, [key], cloned) || changed;
        } else {
            changed = deletePath(before, [key]) || changed;
        }
    }
    for (const glyphName of glyphNames) {
        const source = readPath(fontJson, ['glyphs', glyphName]);
        if (source.found) {
            const cloned = JSON.parse(JSON.stringify(source.value));
            changed =
                writePath(before, ['glyphs', glyphName], cloned) || changed;
        } else {
            changed = deletePath(before, ['glyphs', glyphName]) || changed;
        }
    }
    return changed ? 'updated' : 'unchanged';
}

export function rebasePythonExecutionBaseline(
    beforeFontDataJson: string,
    fontJson: unknown,
    paths: string[]
): string {
    if (!paths.length || !fontJson || typeof fontJson !== 'object') {
        return beforeFontDataJson;
    }
    let before: unknown;
    try {
        before = JSON.parse(beforeFontDataJson);
    } catch {
        return beforeFontDataJson;
    }
    let changed = false;
    for (const path of paths) {
        const segments = segmentsOf(path);
        if (!segments.length) {
            return JSON.stringify(fontJson);
        }
        const source = readPath(fontJson, segments);
        const cloned = source.found
            ? JSON.parse(JSON.stringify(source.value))
            : undefined;
        if (source.found) {
            changed = writePath(before, segments, cloned) || changed;
        } else {
            changed = deletePath(before, segments) || changed;
        }
    }
    return changed ? JSON.stringify(before) : beforeFontDataJson;
}
