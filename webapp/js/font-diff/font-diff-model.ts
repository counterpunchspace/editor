import { isDeepEqual } from '../babelfont-model';
import {
    createSyntheticOperationsFromRustDocHandles,
    type SyntheticChangeOperation
} from '../python-post-execution';
import { createRustDocRootView, getRustDocBackend } from '../rust-doc-store';
import { isPlainObject } from '../yjs-prelim';

export type FontDiffItemKind = 'added' | 'modified' | 'removed';

export interface FontDiffDrawingSnapshot {
    drawingId: string;
    stationId: string | null;
    stationName: string | null;
    kind: FontDiffItemKind;
    beforeWidth: number | null;
    afterWidth: number | null;
    beforeShapes: unknown[];
    afterShapes: unknown[];
    beforeAnchors: unknown[];
    afterAnchors: unknown[];
    changedFields: string[];
}

export interface FontDiffGlyphItem {
    id: string;
    name: string;
    kind: FontDiffItemKind;
    drawings: FontDiffDrawingSnapshot[];
    changedProperties: string[];
    operationIndices: number[];
}

export interface FontDiffKerningItem {
    id: string;
    kind: FontDiffItemKind;
    entryType: 'pair' | 'group';
    stationId: string | null;
    stationName: string | null;
    direction: 'ltr' | 'rtl' | null;
    left: string;
    right: string;
    beforeValue: unknown;
    afterValue: unknown;
    operationIndices: number[];
}

export interface FontDiffFeatureItem {
    id: string;
    kind: FontDiffItemKind;
    section: 'features' | 'classes' | 'prefixes';
    tag: string;
    beforeCode: string;
    afterCode: string;
    operationIndices: number[];
}

export interface FontDiffPropertyItem {
    id: string;
    kind: FontDiffItemKind;
    label: string;
    path: (string | number)[];
    beforeValue: unknown;
    afterValue: unknown;
    operationIndices: number[];
}

export interface FontDiffSummaryCounts {
    totalOperations: number;
    glyphsAdded: number;
    glyphsModified: number;
    glyphsRemoved: number;
    kerningChanged: number;
    featuresChanged: number;
    fontInfoChanged: number;
}

export interface FontDiff {
    isEmpty: boolean;
    summary: FontDiffSummaryCounts;
    glyphs: FontDiffGlyphItem[];
    kerning: FontDiffKerningItem[];
    features: FontDiffFeatureItem[];
    fontInfo: FontDiffPropertyItem[];
    operations: SyntheticChangeOperation[];
}

function readJsonPathFromHandle(
    handle: number,
    path: (string | number)[]
): unknown {
    const backend = getRustDocBackend();
    if (typeof backend.doc_get_path_json === 'function') {
        try {
            const raw = backend.doc_get_path_json(handle, JSON.stringify(path));
            if (
                typeof raw === 'string' &&
                raw.length > 0 &&
                raw !== 'undefined'
            ) {
                return JSON.parse(raw);
            }
            return undefined;
        } catch {
            // Fall through to root view
        }
    }
    let cursor: unknown = createRustDocRootView(handle);
    for (const seg of path) {
        if (cursor == null || typeof cursor !== 'object') return undefined;
        cursor = (cursor as Record<string | number, unknown>)[seg];
    }
    return cursor;
}

function readGlyphRecordByName(
    handle: number,
    glyphName: string
): Record<string, unknown> | null {
    const backend = getRustDocBackend();
    if (typeof backend.doc_glyph_names_json === 'function') {
        try {
            const rawNames = backend.doc_glyph_names_json(handle);
            if (typeof rawNames === 'string') {
                const names = JSON.parse(rawNames) as unknown[];
                const idx = names.indexOf(glyphName);
                if (idx >= 0) {
                    const rec = readJsonPathFromHandle(handle, ['glyphs', idx]);
                    return isPlainObject(rec) ? rec : null;
                }
                return null;
            }
        } catch {
            // Fall through
        }
    }
    const root = createRustDocRootView(handle);
    const glyphs = Array.isArray(root.glyphs) ? root.glyphs : [];
    for (const g of glyphs) {
        if (isPlainObject(g) && g.name === glyphName) {
            return g;
        }
    }
    return null;
}

function readStationNameMap(handle: number): Map<string, string> {
    const map = new Map<string, string>();
    const rawMasters = readJsonPathFromHandle(handle, ['masters']);
    if (!Array.isArray(rawMasters)) return map;
    for (const m of rawMasters) {
        if (!isPlainObject(m) || typeof m.id !== 'string') continue;
        let label = m.id;
        if (
            isPlainObject(m.name) &&
            typeof m.name.dflt === 'string' &&
            m.name.dflt
        ) {
            label = m.name.dflt;
        } else if (typeof m.name === 'string' && m.name) {
            label = m.name;
        }
        map.set(m.id, label);
    }
    return map;
}

function extractStationId(
    drawing: Record<string, unknown> | null
): string | null {
    if (!drawing) return null;
    const master = drawing.master;
    if (isPlainObject(master) && typeof master.master === 'string') {
        return master.master;
    }
    return null;
}

function extractDrawingNumber(
    drawing: Record<string, unknown> | null,
    key: string
): number | null {
    if (!drawing) return null;
    const v = drawing[key];
    return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

function extractDrawingArray(
    drawing: Record<string, unknown> | null,
    key: string
): unknown[] {
    if (!drawing) return [];
    const v = drawing[key];
    return Array.isArray(v) ? v : [];
}

function mapLayersById(
    glyph: Record<string, unknown> | null
): Map<string, Record<string, unknown>> {
    const out = new Map<string, Record<string, unknown>>();
    if (!glyph || !Array.isArray(glyph.layers)) return out;
    for (const layer of glyph.layers) {
        if (isPlainObject(layer) && typeof layer.id === 'string' && layer.id) {
            out.set(layer.id, layer);
        }
    }
    return out;
}

function classifyDrawingChanges(
    before: Record<string, unknown> | null,
    after: Record<string, unknown> | null
): string[] {
    if (!before || !after) return [];
    const changed: string[] = [];
    if (before.width !== after.width) changed.push('width');
    if (!isDeepEqual(before.shapes ?? [], after.shapes ?? [])) {
        changed.push('outlines');
    }
    if (!isDeepEqual(before.anchors ?? [], after.anchors ?? [])) {
        changed.push('anchors');
    }
    if (!isDeepEqual(before.guides ?? [], after.guides ?? [])) {
        changed.push('guides');
    }
    if (!isDeepEqual(before.location ?? null, after.location ?? null)) {
        changed.push('location');
    }
    if (changed.length === 0) {
        changed.push('properties');
    }
    return changed;
}

function extractFeatureCode(value: unknown): string {
    if (typeof value === 'string') return value;
    if (isPlainObject(value) && typeof value.code === 'string') {
        return value.code;
    }
    if (Array.isArray(value) && value.length >= 2) {
        return extractFeatureCode(value[1]);
    }
    return value == null ? '' : JSON.stringify(value, null, 2);
}

function opKind(op: SyntheticChangeOperation): FontDiffItemKind {
    if (op.op === 'add') return 'added';
    if (op.op === 'remove') return 'removed';
    return 'modified';
}

function formatPropertyLabel(path: (string | number)[]): string {
    if (path.length === 0) return 'Font';
    const [head, ...rest] = path;
    if (head === 'names' && rest.length > 0) {
        return `Font name (${rest.join('.')})`;
    }
    if (head === 'masters') return `Stations (${rest.join('.') || 'list'})`;
    if (head === 'axes') return `Axes (${rest.join('.') || 'list'})`;
    if (head === 'instances') return `Instances (${rest.join('.') || 'list'})`;
    if (head === 'upm') return 'Units per em (UPM)';
    if (head === 'glyphOrder') return 'Glyph order';
    return path.map(String).join('.');
}

function parseKerningKey(rawKey: string): [string, string] {
    if (rawKey.includes('\u0000')) {
        const [l, r] = rawKey.split('\u0000');
        return [l ?? '', r ?? ''];
    }
    if (rawKey.includes(',')) {
        const idx = rawKey.indexOf(',');
        return [rawKey.slice(0, idx).trim(), rawKey.slice(idx + 1).trim()];
    }
    return [rawKey, ''];
}

function diffKerningMapEntries(
    stationId: string,
    stationName: string | null,
    direction: 'ltr' | 'rtl',
    beforeMap: unknown,
    afterMap: unknown,
    opIndex: number,
    out: FontDiffKerningItem[]
): void {
    const beforeObj = isPlainObject(beforeMap) ? beforeMap : {};
    const afterObj = isPlainObject(afterMap) ? afterMap : {};
    const keys = new Set([...Object.keys(beforeObj), ...Object.keys(afterObj)]);
    for (const key of keys) {
        const bVal = beforeObj[key];
        const aVal = afterObj[key];
        if (isDeepEqual(bVal, aVal)) continue;
        const [left, right] = parseKerningKey(key);
        const kind: FontDiffItemKind =
            bVal === undefined
                ? 'added'
                : aVal === undefined
                  ? 'removed'
                  : 'modified';
        out.push({
            id: `kern:${stationId}:${direction}:${key}`,
            kind,
            entryType: 'pair',
            stationId,
            stationName,
            direction,
            left,
            right,
            beforeValue: bVal ?? null,
            afterValue: aVal ?? null,
            operationIndices: [opIndex]
        });
    }
}

/**
 * Compute a categorized, serializable `FontDiff` between two `RustDoc` handles.
 * Reuses the O(|glyphs|) pointer-identity Rust diff (`doc_diff_changed_glyph_names`)
 * and `diffFontDataToPatchPairs`.
 */
export function computeFontDiff(
    beforeHandle: number,
    afterHandle: number
): FontDiff {
    const afterRoot = createRustDocRootView(afterHandle) as Record<
        string,
        unknown
    >;
    const operations = createSyntheticOperationsFromRustDocHandles(
        beforeHandle,
        afterHandle,
        null,
        afterRoot
    );

    if (operations.length === 0) {
        return {
            isEmpty: true,
            summary: {
                totalOperations: 0,
                glyphsAdded: 0,
                glyphsModified: 0,
                glyphsRemoved: 0,
                kerningChanged: 0,
                featuresChanged: 0,
                fontInfoChanged: 0
            },
            glyphs: [],
            kerning: [],
            features: [],
            fontInfo: [],
            operations: []
        };
    }

    const stationNames = new Map<string, string>([
        ...readStationNameMap(beforeHandle),
        ...readStationNameMap(afterHandle)
    ]);

    const glyphOpsByName = new Map<
        string,
        {
            opIndices: number[];
            properties: Set<string>;
            wholeOp?: SyntheticChangeOperation;
        }
    >();
    const kerning: FontDiffKerningItem[] = [];
    const features: FontDiffFeatureItem[] = [];
    const fontInfo: FontDiffPropertyItem[] = [];

    operations.forEach((op, index) => {
        const path = op.path;
        const head = path[0];

        if (head === 'glyphs' && typeof path[1] === 'string') {
            const glyphName = path[1];
            let bucket = glyphOpsByName.get(glyphName);
            if (!bucket) {
                bucket = { opIndices: [], properties: new Set() };
                glyphOpsByName.set(glyphName, bucket);
            }
            bucket.opIndices.push(index);
            if (path.length === 2) {
                bucket.wholeOp = op;
            } else if (path[2] !== 'layers') {
                bucket.properties.add(String(path[2]));
            }
            return;
        }

        if (head === 'first_kern_groups' || head === 'second_kern_groups') {
            const groupName = path[1] != null ? String(path[1]) : head;
            kerning.push({
                id: `kern-group:${head}:${groupName}`,
                kind: opKind(op),
                entryType: 'group',
                stationId: null,
                stationName: null,
                direction: null,
                left: head === 'first_kern_groups' ? `@${groupName}` : '',
                right: head === 'second_kern_groups' ? `@${groupName}` : '',
                beforeValue: op.oldValue ?? null,
                afterValue: op.newValue ?? null,
                operationIndices: [index]
            });
            return;
        }

        if (head === 'masters' && path.length === 1) {
            const beforeMasters = Array.isArray(op.oldValue) ? op.oldValue : [];
            const afterMasters = Array.isArray(op.newValue) ? op.newValue : [];
            const beforeById = new Map<string, Record<string, unknown>>();
            const afterById = new Map<string, Record<string, unknown>>();
            for (const m of beforeMasters) {
                if (isPlainObject(m) && typeof m.id === 'string') {
                    beforeById.set(m.id, m);
                }
            }
            for (const m of afterMasters) {
                if (isPlainObject(m) && typeof m.id === 'string') {
                    afterById.set(m.id, m);
                }
            }
            let nonKerningChanged =
                beforeMasters.length !== afterMasters.length;
            const allIds = new Set([...beforeById.keys(), ...afterById.keys()]);
            for (const sid of allIds) {
                const bm = beforeById.get(sid);
                const am = afterById.get(sid);
                const sName = stationNames.get(sid) ?? sid;
                if (bm && am) {
                    if (!isDeepEqual(bm.kerning ?? {}, am.kerning ?? {})) {
                        diffKerningMapEntries(
                            sid,
                            sName,
                            'ltr',
                            bm.kerning,
                            am.kerning,
                            index,
                            kerning
                        );
                    }
                    if (
                        !isDeepEqual(bm.kerning_rtl ?? {}, am.kerning_rtl ?? {})
                    ) {
                        diffKerningMapEntries(
                            sid,
                            sName,
                            'rtl',
                            bm.kerning_rtl,
                            am.kerning_rtl,
                            index,
                            kerning
                        );
                    }
                    const stripKern = (m: Record<string, unknown>) => {
                        const copy = { ...m };
                        delete copy.kerning;
                        delete copy.kerning_rtl;
                        return copy;
                    };
                    if (!isDeepEqual(stripKern(bm), stripKern(am))) {
                        nonKerningChanged = true;
                    }
                } else {
                    nonKerningChanged = true;
                }
            }
            if (nonKerningChanged) {
                fontInfo.push({
                    id: `info:masters`,
                    kind: opKind(op),
                    label: 'Stations',
                    path,
                    beforeValue: op.oldValue,
                    afterValue: op.newValue,
                    operationIndices: [index]
                });
            }
            return;
        }

        if (head === 'features') {
            const sectionRaw = path[1];
            const section: 'features' | 'classes' | 'prefixes' =
                sectionRaw === 'classes'
                    ? 'classes'
                    : sectionRaw === 'prefixes'
                      ? 'prefixes'
                      : 'features';
            let tag = path.slice(2).join('.') || section;
            if (section === 'features' && typeof path[2] === 'number') {
                const afterFeats = readJsonPathFromHandle(afterHandle, [
                    'features',
                    'features',
                    path[2]
                ]);
                const beforeFeats = readJsonPathFromHandle(beforeHandle, [
                    'features',
                    'features',
                    path[2]
                ]);
                const tuple = Array.isArray(afterFeats)
                    ? afterFeats
                    : Array.isArray(beforeFeats)
                      ? beforeFeats
                      : null;
                if (tuple && typeof tuple[0] === 'string') {
                    tag = tuple[0];
                }
            }
            features.push({
                id: `feat:${section}:${tag}:${index}`,
                kind: opKind(op),
                section,
                tag,
                beforeCode: extractFeatureCode(op.oldValue),
                afterCode: extractFeatureCode(op.newValue),
                operationIndices: [index]
            });
            return;
        }

        fontInfo.push({
            id: `info:${path.map(String).join('.')}`,
            kind: opKind(op),
            label: formatPropertyLabel(path),
            path,
            beforeValue: op.oldValue,
            afterValue: op.newValue,
            operationIndices: [index]
        });
    });

    const glyphs: FontDiffGlyphItem[] = [];
    let glyphsAdded = 0;
    let glyphsModified = 0;
    let glyphsRemoved = 0;

    for (const [name, bucket] of glyphOpsByName.entries()) {
        const beforeGlyph = readGlyphRecordByName(beforeHandle, name);
        const afterGlyph = readGlyphRecordByName(afterHandle, name);
        let kind: FontDiffItemKind = 'modified';
        if (bucket.wholeOp?.op === 'add' || (!beforeGlyph && afterGlyph)) {
            kind = 'added';
            glyphsAdded += 1;
        } else if (
            bucket.wholeOp?.op === 'remove' ||
            (beforeGlyph && !afterGlyph)
        ) {
            kind = 'removed';
            glyphsRemoved += 1;
        } else {
            glyphsModified += 1;
        }

        const beforeLayers = mapLayersById(beforeGlyph);
        const afterLayers = mapLayersById(afterGlyph);
        const allLayerIds = new Set([
            ...beforeLayers.keys(),
            ...afterLayers.keys()
        ]);
        const drawings: FontDiffDrawingSnapshot[] = [];
        for (const lid of allLayerIds) {
            const bl = beforeLayers.get(lid) ?? null;
            const al = afterLayers.get(lid) ?? null;
            if (bl && al && isDeepEqual(bl, al)) continue;
            const dKind: FontDiffItemKind = !bl
                ? 'added'
                : !al
                  ? 'removed'
                  : 'modified';
            const stationId = extractStationId(al) ?? extractStationId(bl);
            drawings.push({
                drawingId: lid,
                stationId,
                stationName: stationId
                    ? (stationNames.get(stationId) ?? stationId)
                    : null,
                kind: dKind,
                beforeWidth: extractDrawingNumber(bl, 'width'),
                afterWidth: extractDrawingNumber(al, 'width'),
                beforeShapes: extractDrawingArray(bl, 'shapes'),
                afterShapes: extractDrawingArray(al, 'shapes'),
                beforeAnchors: extractDrawingArray(bl, 'anchors'),
                afterAnchors: extractDrawingArray(al, 'anchors'),
                changedFields: classifyDrawingChanges(bl, al)
            });
        }

        glyphs.push({
            id: `glyph:${name}`,
            name,
            kind,
            drawings,
            changedProperties: Array.from(bucket.properties),
            operationIndices: bucket.opIndices
        });
    }

    glyphs.sort((a, b) => a.name.localeCompare(b.name));

    return {
        isEmpty: false,
        summary: {
            totalOperations: operations.length,
            glyphsAdded,
            glyphsModified,
            glyphsRemoved,
            kerningChanged: kerning.length,
            featuresChanged: features.length,
            fontInfoChanged: fontInfo.length
        },
        glyphs,
        kerning,
        features,
        fontInfo,
        operations
    };
}

export function formatFontDiffBriefSummary(diff: FontDiff): string {
    if (diff.isEmpty) return 'No font changes';
    const parts: string[] = [];
    const totalGlyphs =
        diff.summary.glyphsAdded +
        diff.summary.glyphsModified +
        diff.summary.glyphsRemoved;
    if (totalGlyphs > 0) {
        parts.push(`${totalGlyphs} ${totalGlyphs === 1 ? 'glyph' : 'glyphs'}`);
    }
    if (diff.summary.kerningChanged > 0) {
        parts.push(
            `${diff.summary.kerningChanged} kerning ${diff.summary.kerningChanged === 1 ? 'change' : 'changes'}`
        );
    }
    if (diff.summary.featuresChanged > 0) {
        parts.push(
            `${diff.summary.featuresChanged} ${diff.summary.featuresChanged === 1 ? 'feature' : 'features'}`
        );
    }
    if (diff.summary.fontInfoChanged > 0) {
        parts.push(
            `${diff.summary.fontInfoChanged} font info ${diff.summary.fontInfoChanged === 1 ? 'field' : 'fields'}`
        );
    }
    return parts.length > 0
        ? parts.join(', ')
        : `${diff.summary.totalOperations} changes`;
}
