import { isRecord as isPlainRecord } from './type-guards';
import { cloneJsonValue } from './babelfont-model';
import { DRAWING_FORMAT_SPECIFIC_KEY } from './change-bridge-ydoc';
import {
    describeDrawingStationViolation,
    RESTING_DRAWING_IDENTITY_KEYS,
    toRestingDrawingJson
} from './resting-drawing-json';

export type StationNameRecord = {
    id?: string;
    name?: string | { dflt?: string };
};

export interface NormalizeGlyphSnapshotOptions {
    strictDrawings?: boolean;
    ignoreExisting?: boolean;
    cloneIncoming?: boolean;
    cloneExisting?: boolean;
    stations?: ReadonlyArray<StationNameRecord>;
}

export interface PreparedRestingDrawing {
    record: Record<string, unknown>;
    existing: Record<string, unknown> | undefined;
}

/**
 * A drawing read from or written to Yjs lacks a field every drawing must
 * have: a finite `width`, a non-empty string `id`, or a `master` that names
 * an existing station. Nothing fills it in; the document is refused.
 */
export class DrawingInvariantError extends Error {
    readonly drawingId: string;
    constructor(drawingId: string, problem: string, context: string) {
        super(
            `[PatchSyncEngine] Drawing ${drawingId || '(no id)'} ${problem} (${context})`
        );
        this.name = 'DrawingInvariantError';
        this.drawingId = drawingId;
    }
}

export function indexSnapshotsByKey(
    items: Array<Record<string, unknown>>,
    keyField: string
): Map<string, Record<string, unknown>> {
    const byKey = new Map<string, Record<string, unknown>>();
    for (const item of items) {
        if (item && typeof item === 'object')
            byKey.set(String(item[keyField] || ''), item);
    }
    return byKey;
}

export function coerceFontGlyphSnapshots(
    glyphsSnapshot: unknown
): Array<Record<string, unknown>> {
    if (Array.isArray(glyphsSnapshot))
        return glyphsSnapshot.filter(isPlainRecord);
    if (isPlainRecord(glyphsSnapshot)) {
        return Object.entries(glyphsSnapshot)
            .filter(([, glyph]) => !!glyph && typeof glyph === 'object')
            .map(([glyphName, glyph]) => {
                const glyphRecord = cloneJsonValue(glyph) as Record<
                    string,
                    unknown
                >;
                if (
                    typeof glyphRecord.name !== 'string' ||
                    !glyphRecord.name.length
                )
                    glyphRecord.name = glyphName;
                return glyphRecord;
            });
    }
    return [];
}

export function coerceGlyphDrawingSnapshots(
    drawingsSnapshot: unknown
): Array<Record<string, unknown>> {
    if (Array.isArray(drawingsSnapshot))
        return drawingsSnapshot.filter(isPlainRecord);
    if (isPlainRecord(drawingsSnapshot)) {
        return Object.entries(drawingsSnapshot)
            .filter(([, drawing]) => !!drawing && typeof drawing === 'object')
            .map(([drawingId, drawing]) => {
                const drawingRecord = cloneJsonValue(drawing) as Record<
                    string,
                    unknown
                >;
                // The key never stands in for a missing id.
                if (drawingRecord.id !== drawingId) {
                    throw new DrawingInvariantError(
                        drawingId,
                        typeof drawingRecord.id === 'string' &&
                            drawingRecord.id.length
                            ? `carries the id ${drawingRecord.id}`
                            : 'has no id',
                        'glyph drawings'
                    );
                }
                return drawingRecord;
            });
    }
    return [];
}

export function normalizeDrawingStationSnapshot(
    drawingRecord: Record<string, unknown>
): void {
    const normalizeStationValue = (
        stationValue: unknown
    ): Record<string, unknown> | null => {
        if (!stationValue || typeof stationValue !== 'object') {
            if (typeof stationValue === 'string' && stationValue.length) {
                return {
                    type: 'DefaultForMaster',
                    master: stationValue
                };
            }
            return null;
        }
        if (Array.isArray(stationValue)) return null;
        const stationRecord = cloneJsonValue(stationValue) as Record<
            string,
            unknown
        >;
        if (stationRecord.type === 'FreeFloating')
            return { type: 'FreeFloating' };
        if (
            (stationRecord.type === 'DefaultForMaster' ||
                stationRecord.type === 'AssociatedWithMaster') &&
            typeof stationRecord.master === 'string' &&
            stationRecord.master.length
        ) {
            return {
                type: stationRecord.type,
                master: stationRecord.master
            };
        }
        const stationAliases: ReadonlyArray<
            readonly [string, 'DefaultForMaster' | 'AssociatedWithMaster']
        > = [
            ['master', 'DefaultForMaster'],
            ['DefaultForMaster', 'DefaultForMaster'],
            ['default_for_master', 'DefaultForMaster'],
            ['AssociatedWithMaster', 'AssociatedWithMaster'],
            ['associated_with_master', 'AssociatedWithMaster']
        ];
        for (const [key, type] of stationAliases) {
            const candidate = stationRecord[key];
            if (typeof candidate === 'string' && candidate.length) {
                return { type, master: candidate };
            }
        }
        if ('FreeFloating' in stationRecord) return { type: 'FreeFloating' };
        return null;
    };
    const normalizedStation = normalizeStationValue(drawingRecord.master);
    // A station link the drawing does not carry is never taken from the
    // stored drawing: a whole drawing without one, or a delta that
    // writes a missing or unreadable one, is left as it is and refused
    // by the invariant checks that follow. A delta that does not touch
    // `master` never gets here.
    if (normalizedStation) drawingRecord.master = normalizedStation;
}

/**
 * Every drawing has a finite width, a non-empty string id equal to its
 * key, and a station reference (`master`) naming a station by id or
 * marking it a free drawing. A background drawing belongs to the drawing
 * it is behind and does not interpolate: its reference must be there,
 * but imported fonts leave its station id empty. Throws
 * DrawingInvariantError otherwise.
 */
export function assertDrawingInvariants(
    drawingId: string,
    record: Record<string, unknown>,
    context: string
): void {
    if (typeof record.width !== 'number' || !Number.isFinite(record.width)) {
        throw new DrawingInvariantError(
            drawingId,
            'has no finite width',
            context
        );
    }
    if (typeof record.id !== 'string' || !record.id.length)
        throw new DrawingInvariantError(drawingId, 'has no id', context);
    if (record.id !== drawingId) {
        throw new DrawingInvariantError(
            drawingId,
            `carries the id ${record.id}`,
            context
        );
    }
    const isBackground = record.is_background === true;
    const violation = describeDrawingStationViolation(record.master, {
        isBackground
    });
    if (violation)
        throw new DrawingInvariantError(drawingId, violation, context);
}

/**
 * Prepare a normalized drawing record and its `existing` reference before
 * applying `toRestingDrawingJson`. Used by `normalizeDrawingSnapshot` and by
 * `PatchSyncEngine._normalizeDrawingSnapshot` (which invokes
 * `toRestingDrawingJson` directly to satisfy the resting-layer codec chokepoint).
 */
export function prepareNormalizedDrawingSnapshot(
    drawingId: string,
    drawingSnapshot: unknown,
    existingDrawingSnapshot?: unknown,
    preserveMissingKeys = true,
    isExistingFresh?: boolean,
    fromStore = false,
    isIncomingFresh = false,
    stations?: ReadonlyArray<StationNameRecord>
): PreparedRestingDrawing | null {
    if (!isPlainRecord(drawingSnapshot)) return null;
    if (fromStore) {
        preserveMissingKeys = false;
        existingDrawingSnapshot = undefined;
    }
    const existingDrawingRecord = isPlainRecord(existingDrawingSnapshot)
        ? isExistingFresh
            ? existingDrawingSnapshot
            : (cloneJsonValue(existingDrawingSnapshot) as Record<
                  string,
                  unknown
              >)
        : {};
    const incomingDrawingRecord = isIncomingFresh
        ? (drawingSnapshot as Record<string, unknown>)
        : (cloneJsonValue(drawingSnapshot) as Record<string, unknown>);
    const mergedDrawingRecord = preserveMissingKeys
        ? {
              ...existingDrawingRecord,
              ...incomingDrawingRecord
          }
        : { ...incomingDrawingRecord };
    // A drawing's identity comes from the incoming drawing alone, never
    // from an older copy: a snapshot is a whole drawing, and one without
    // its width, id or station is refused below, not patched up.
    for (const key of RESTING_DRAWING_IDENTITY_KEYS as readonly string[]) {
        if (incomingDrawingRecord[key] === undefined)
            delete mergedDrawingRecord[key];
    }
    normalizeDrawingStationSnapshot(mergedDrawingRecord);
    assertDrawingInvariants(drawingId, mergedDrawingRecord, 'projection');
    const drawingStation = mergedDrawingRecord.master;
    if (
        isPlainRecord(drawingStation) &&
        drawingStation.type === 'DefaultForMaster' &&
        typeof drawingStation.master === 'string' &&
        typeof mergedDrawingRecord.name === 'string'
    ) {
        const stationName = Array.isArray(stations)
            ? stations.find((station) => station?.id === drawingStation.master)
                  ?.name
            : undefined;
        const normalizedStationName =
            typeof stationName === 'string'
                ? stationName
                : stationName && typeof stationName === 'object'
                  ? String(stationName.dflt || '')
                  : '';
        if (
            !mergedDrawingRecord.name.length ||
            (normalizedStationName &&
                mergedDrawingRecord.name === normalizedStationName)
        )
            delete mergedDrawingRecord.name;
    }
    for (const [key, value] of Object.entries(mergedDrawingRecord)) {
        if (value === undefined) delete mergedDrawingRecord[key];
    }
    const incomingHasShapes = Object.prototype.hasOwnProperty.call(
        incomingDrawingRecord,
        'shapes'
    );
    const existingShapes = existingDrawingRecord.shapes;
    if (
        preserveMissingKeys &&
        !incomingHasShapes &&
        Array.isArray(existingShapes) &&
        existingShapes.length > 0
    )
        mergedDrawingRecord.shapes = existingShapes;
    if (mergedDrawingRecord.isInterpolated === false)
        delete mergedDrawingRecord.isInterpolated;
    const formatSpecific = mergedDrawingRecord[DRAWING_FORMAT_SPECIFIC_KEY];
    if (
        isPlainRecord(formatSpecific) &&
        Object.keys(formatSpecific).length === 0
    )
        delete mergedDrawingRecord[DRAWING_FORMAT_SPECIFIC_KEY];
    return {
        record: mergedDrawingRecord,
        existing: preserveMissingKeys ? existingDrawingRecord : undefined
    };
}

export function normalizeDrawingSnapshot(
    drawingId: string,
    drawingSnapshot: unknown,
    existingDrawingSnapshot?: unknown,
    preserveMissingKeys = true,
    isExistingFresh?: boolean,
    fromStore = false,
    isIncomingFresh = false,
    stations?: ReadonlyArray<StationNameRecord>
): unknown {
    const prepared = prepareNormalizedDrawingSnapshot(
        drawingId,
        drawingSnapshot,
        existingDrawingSnapshot,
        preserveMissingKeys,
        isExistingFresh,
        fromStore,
        isIncomingFresh,
        stations
    );
    if (!prepared) return drawingSnapshot;
    return toRestingDrawingJson(prepared.record, {
        existing: prepared.existing,
        mode: 'replace',
        context: 'history snapshot'
    });
}

export function normalizeGlyphSnapshot(
    glyphSnapshot: unknown,
    existingGlyphSnapshot?: unknown,
    options?: NormalizeGlyphSnapshotOptions
): unknown {
    if (!isPlainRecord(glyphSnapshot)) return glyphSnapshot;
    const ignoreExisting = options?.ignoreExisting === true;
    const existingGlyphRecord =
        !ignoreExisting && isPlainRecord(existingGlyphSnapshot)
            ? options?.cloneExisting === false
                ? existingGlyphSnapshot
                : (cloneJsonValue(existingGlyphSnapshot) as Record<
                      string,
                      unknown
                  >)
            : {};
    const incomingGlyphRecord = (
        options?.cloneIncoming === false
            ? glyphSnapshot
            : cloneJsonValue(glyphSnapshot)
    ) as Record<string, unknown>;
    const mergedGlyphRecord = ignoreExisting
        ? { ...incomingGlyphRecord }
        : {
              ...existingGlyphRecord,
              ...incomingGlyphRecord
          };
    if (Object.prototype.hasOwnProperty.call(incomingGlyphRecord, 'layers')) {
        const incomingDrawings = coerceGlyphDrawingSnapshots(
            incomingGlyphRecord.layers
        );
        const existingDrawings = coerceGlyphDrawingSnapshots(
            existingGlyphRecord.layers
        );
        const existingDrawingsById = indexSnapshotsByKey(
            existingDrawings,
            'id'
        );
        mergedGlyphRecord.layers = incomingDrawings
            .map((drawing) => {
                const drawingId =
                    drawing && typeof drawing === 'object'
                        ? String(drawing.id || '')
                        : '';
                if (!drawingId) {
                    throw new DrawingInvariantError(
                        '',
                        'has no id',
                        'glyph snapshot'
                    );
                }
                return normalizeDrawingSnapshot(
                    drawingId,
                    drawing,
                    ignoreExisting
                        ? undefined
                        : existingDrawingsById.get(drawingId),
                    !ignoreExisting,
                    true,
                    options?.strictDrawings === true,
                    true,
                    options?.stations
                );
            })
            .filter((drawing): drawing is Record<string, unknown> => !!drawing);
    }
    return mergedGlyphRecord;
}

export function normalizeFontSnapshot(
    fontSnapshot: unknown,
    existingFontSnapshot?: unknown,
    stations?: ReadonlyArray<StationNameRecord>
): unknown {
    if (!isPlainRecord(fontSnapshot)) return fontSnapshot;
    const existingFontRecord = isPlainRecord(existingFontSnapshot)
        ? (cloneJsonValue(existingFontSnapshot) as Record<string, unknown>)
        : {};
    const normalizedFontRecord = cloneJsonValue(fontSnapshot) as Record<
        string,
        unknown
    >;
    const resolvedStations =
        stations ??
        (Array.isArray(normalizedFontRecord.masters)
            ? (normalizedFontRecord.masters as ReadonlyArray<StationNameRecord>)
            : undefined);
    if (Object.prototype.hasOwnProperty.call(normalizedFontRecord, 'glyphs')) {
        const incomingGlyphs = coerceFontGlyphSnapshots(
            normalizedFontRecord.glyphs
        );
        const existingGlyphs = coerceFontGlyphSnapshots(
            existingFontRecord.glyphs
        );
        const existingGlyphsByName = indexSnapshotsByKey(
            existingGlyphs,
            'name'
        );
        normalizedFontRecord.glyphs = incomingGlyphs
            .map((glyph) => {
                const glyphName =
                    glyph && typeof glyph === 'object'
                        ? String(glyph.name || '')
                        : '';
                if (!glyphName) return null;
                return normalizeGlyphSnapshot(
                    glyph,
                    existingGlyphsByName.get(glyphName),
                    { stations: resolvedStations }
                );
            })
            .filter((glyph): glyph is Record<string, unknown> => !!glyph);
    }
    return normalizedFontRecord;
}
