import {
    designspaceToUserspace as ftD2U,
    normalizeLocation as ftNormLoc,
    normalizeValue as ftNormVal,
    piecewiseLinearMap,
    userspaceToDesignspace as ftU2D
} from '@simoncozens/fonttypes';
import type {
    Axis as FtAxis,
    DesignspaceCoordinate,
    DesignspaceLocation,
    NormalizedCoordinate,
    NormalizedLocation,
    UserspaceCoordinate,
    UserspaceLocation,
    UserspaceToDesignspaceMapping
} from '@simoncozens/fonttypes';
import type { Babelfont } from './babelfont';
import { getRustDocBackend } from './rust-doc-store';

export {
    piecewiseLinearMap,
    type DesignspaceCoordinate,
    type DesignspaceLocation,
    type NormalizedCoordinate,
    type NormalizedLocation,
    type UserspaceCoordinate,
    type UserspaceLocation
};
export type AxisExtensionResult = { axes: Babelfont.Axis[]; changed: boolean };
export type UserspaceAxisRange = {
    tag: string;
    min: number;
    max: number;
    default: number;
};

const normAxis = (a: Babelfont.Axis): FtAxis => {
    const def = Number(a.default ?? a.min ?? a.max ?? 0) as UserspaceCoordinate;
    return {
        tag: a.tag,
        name: a.name?.en || Object.values(a.name || {})[0] || a.tag,
        min: Number(a.min ?? def) as UserspaceCoordinate,
        max: Number(a.max ?? def) as UserspaceCoordinate,
        default: def,
        map: a.map?.map(([u, d]) => [
            Number(u) as UserspaceCoordinate,
            Number(d) as DesignspaceCoordinate
        ]) as UserspaceToDesignspaceMapping | undefined,
        hidden: a.hidden
    };
};
const normAxes = (axes?: Babelfont.Axis[] | null): FtAxis[] =>
    (axes || []).map(normAxis);
export const userspaceToDesignspace = (
    loc: UserspaceLocation,
    axes: Babelfont.Axis[]
): DesignspaceLocation => {
    try {
        const wasm = getRustDocBackend();
        if (typeof wasm.core_userspace_to_designspace === 'function') {
            return JSON.parse(
                wasm.core_userspace_to_designspace(
                    JSON.stringify(loc),
                    JSON.stringify(axes || [])
                )
            ) as DesignspaceLocation;
        }
    } catch {
        // Fallback when WASM is unavailable in isolated unit tests.
    }
    return ftU2D(loc, normAxes(axes));
};
export const designspaceToUserspace = (
    loc: DesignspaceLocation,
    axes: Babelfont.Axis[]
): UserspaceLocation => {
    try {
        const wasm = getRustDocBackend();
        if (typeof wasm.core_designspace_to_userspace === 'function') {
            return JSON.parse(
                wasm.core_designspace_to_userspace(
                    JSON.stringify(loc),
                    JSON.stringify(axes || [])
                )
            ) as UserspaceLocation;
        }
    } catch {
        // Fallback when WASM is unavailable in isolated unit tests.
    }
    return ftD2U(loc, normAxes(axes));
};
export const normalizeLocation = (
    loc: DesignspaceLocation,
    axes: Babelfont.Axis[]
): NormalizedLocation => {
    try {
        const wasm = getRustDocBackend();
        if (typeof wasm.core_normalize_location === 'function') {
            return JSON.parse(
                wasm.core_normalize_location(
                    JSON.stringify(loc),
                    JSON.stringify(axes || [])
                )
            ) as NormalizedLocation;
        }
    } catch {
        // Fallback when WASM is unavailable in isolated unit tests.
    }
    return ftNormLoc(loc, normAxes(axes));
};
export const normalizeValue = (
    v: DesignspaceCoordinate,
    axis: Babelfont.Axis,
    extrapolate = false
): NormalizedCoordinate => {
    try {
        const wasm = getRustDocBackend();
        if (typeof wasm.core_normalize_value === 'function') {
            return wasm.core_normalize_value(
                Number(v),
                JSON.stringify(axis),
                extrapolate
            ) as NormalizedCoordinate;
        }
    } catch {
        // Fallback when WASM is unavailable in isolated unit tests.
    }
    return ftNormVal(v, normAxis(axis), extrapolate);
};
export const extendAxesForDesignspaceLocation = (
    axes: Babelfont.Axis[] | undefined | null,
    loc: DesignspaceLocation | undefined | null
): AxisExtensionResult => {
    const src = Array.isArray(axes) ? axes : [];
    if (!loc || !src.length || !Object.keys(loc).length)
        return { axes: src.map((a) => ({ ...a })), changed: false };
    return JSON.parse(
        getRustDocBackend().core_extend_axes_for_designspace_location!(
            JSON.stringify(src),
            JSON.stringify(loc)
        )
    );
};
export const userspaceAxisRanges = (
    axes: Babelfont.Axis[]
): UserspaceAxisRange[] =>
    normAxes(axes).map((a) => ({
        tag: a.tag,
        min: Math.min(Number(a.min), Number(a.max)),
        max: Math.max(Number(a.min), Number(a.max)),
        default: Number(a.default)
    }));
export const clampToAxisRange = (v: number, a: UserspaceAxisRange): number =>
    Number.isFinite(v) ? Math.min(a.max, Math.max(a.min, v)) : a.default;
export const reconcileUserspaceLocation = (
    loc: UserspaceLocation,
    axes: readonly UserspaceAxisRange[]
): UserspaceLocation =>
    Object.fromEntries(
        axes.map((a) => [
            a.tag,
            (loc[a.tag] === undefined
                ? a.default
                : clampToAxisRange(
                      Number(loc[a.tag]),
                      a
                  )) as UserspaceCoordinate
        ])
    );
export const userspaceLocationsEqual = (
    l: UserspaceLocation,
    r: UserspaceLocation
): boolean => {
    const ks = Object.keys(l);
    return (
        ks.length === Object.keys(r).length &&
        ks.every((t) => t in r && Number(l[t]) === Number(r[t]))
    );
};
export const designspaceLocationsMatch = (
    l: DesignspaceLocation | undefined,
    r: DesignspaceLocation | undefined,
    tags: readonly string[],
    eps = 0
): boolean =>
    Boolean(l && r) &&
    [...new Set([...tags, ...Object.keys(l!), ...Object.keys(r!)])].every(
        (t) => Math.abs(Number(l![t] ?? 0) - Number(r![t] ?? 0)) <= eps
    );
