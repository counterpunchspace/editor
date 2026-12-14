import {
    designspaceToUserspace as fonttypesDesignspaceToUserspace,
    normalizeLocation as fonttypesNormalizeLocation,
    normalizeValue as fonttypesNormalizeValue,
    piecewiseLinearMap,
    userspaceToDesignspace as fonttypesUserspaceToDesignspace
} from '@simoncozens/fonttypes';
import type {
    Axis as FonttypesAxis,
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

function asUserspaceCoordinate(value: number): UserspaceCoordinate {
    return Number(value) as UserspaceCoordinate;
}

function asDesignspaceCoordinate(value: number): DesignspaceCoordinate {
    return Number(value) as DesignspaceCoordinate;
}

function normalizeAxis(axis: Babelfont.Axis): FonttypesAxis {
    const defaultValue = asUserspaceCoordinate(
        Number(axis.default ?? axis.min ?? axis.max ?? 0)
    );
    const minValue = asUserspaceCoordinate(
        Number(axis.min ?? Number(defaultValue))
    );
    const maxValue = asUserspaceCoordinate(
        Number(axis.max ?? Number(defaultValue))
    );

    return {
        tag: axis.tag,
        name: axis.name?.en || Object.values(axis.name || {})[0] || axis.tag,
        min: minValue,
        max: maxValue,
        default: defaultValue,
        map: axis.map
            ? (axis.map.map(([userspace, designspace]) => [
                  asUserspaceCoordinate(Number(userspace)),
                  asDesignspaceCoordinate(Number(designspace))
              ]) as UserspaceToDesignspaceMapping)
            : undefined,
        hidden: axis.hidden
    };
}

function normalizeAxes(axes?: Babelfont.Axis[] | null): FonttypesAxis[] {
    return (axes || []).map(normalizeAxis);
}

export function userspaceToDesignspace(
    location: UserspaceLocation,
    axes: Babelfont.Axis[]
): DesignspaceLocation {
    return fonttypesUserspaceToDesignspace(location, normalizeAxes(axes));
}

export function designspaceToUserspace(
    location: DesignspaceLocation,
    axes: Babelfont.Axis[]
): UserspaceLocation {
    return fonttypesDesignspaceToUserspace(location, normalizeAxes(axes));
}

export function normalizeLocation(
    location: DesignspaceLocation,
    axes: Babelfont.Axis[]
): NormalizedLocation {
    return fonttypesNormalizeLocation(location, normalizeAxes(axes));
}

export function normalizeValue(
    value: DesignspaceCoordinate,
    axis: Babelfont.Axis,
    extrapolate: boolean = false
): NormalizedCoordinate {
    return fonttypesNormalizeValue(value, normalizeAxis(axis), extrapolate);
}

export type AxisExtensionResult = {
    axes: Babelfont.Axis[];
    changed: boolean;
};

/**
 * Extend axis userspace min/max (and map endpoints when present) so a station
 * designspace location is inside the declared axis range. Returns a cloned
 * axes array; `changed` is false when no extension was required.
 */
export function extendAxesForDesignspaceLocation(
    axes: Babelfont.Axis[] | undefined | null,
    designLocation: DesignspaceLocation | undefined | null
): AxisExtensionResult {
    const sourceAxes = Array.isArray(axes) ? axes : [];
    if (
        !designLocation ||
        sourceAxes.length === 0 ||
        Object.keys(designLocation).length === 0
    ) {
        return {
            axes: sourceAxes.map((axis) => ({ ...axis })),
            changed: false
        };
    }
    const wasm = getRustDocBackend();
    if (!wasm?.core_extend_axes_for_designspace_location) {
        throw new Error(
            'Rust WASM core_extend_axes_for_designspace_location is not loaded.'
        );
    }
    return JSON.parse(
        wasm.core_extend_axes_for_designspace_location(
            JSON.stringify(sourceAxes),
            JSON.stringify(designLocation)
        )
    ) as AxisExtensionResult;
}

export type UserspaceAxisRange = {
    tag: string;
    min: number;
    max: number;
    default: number;
};

/** Userspace ranges of a font's axes, hidden axes included. */
export function userspaceAxisRanges(
    axes: Babelfont.Axis[]
): UserspaceAxisRange[] {
    return normalizeAxes(axes).map((axis) => ({
        tag: axis.tag,
        min: Math.min(Number(axis.min), Number(axis.max)),
        max: Math.max(Number(axis.min), Number(axis.max)),
        default: Number(axis.default)
    }));
}

/** Clamps `value` into the axis range; non-finite values become the default. */
export function clampToAxisRange(
    value: number,
    axis: UserspaceAxisRange
): number {
    if (!Number.isFinite(value)) {
        return axis.default;
    }
    return Math.min(axis.max, Math.max(axis.min, value));
}

/**
 * Restricts a userspace location to the font's axes. Tags the font does not
 * define are dropped, values are clamped into each axis range, and missing
 * axes get their default. Locations arrive from URLs, saved state and other
 * fonts; interpolation rejects unknown axes and extrapolates out-of-range
 * values into unusable outlines.
 */
export function reconcileUserspaceLocation(
    location: UserspaceLocation,
    axes: readonly UserspaceAxisRange[]
): UserspaceLocation {
    const reconciled: UserspaceLocation = {};
    for (const axis of axes) {
        const raw = location[axis.tag];
        reconciled[axis.tag] = asUserspaceCoordinate(
            raw === undefined
                ? axis.default
                : clampToAxisRange(Number(raw), axis)
        );
    }
    return reconciled;
}

/** True when both locations hold the same tags with the same values. */
export function userspaceLocationsEqual(
    left: UserspaceLocation,
    right: UserspaceLocation
): boolean {
    const leftTags = Object.keys(left);
    if (leftTags.length !== Object.keys(right).length) {
        return false;
    }
    return leftTags.every(
        (tag) => tag in right && Number(left[tag]) === Number(right[tag])
    );
}

/**
 * True when two designspace locations match across the union of `axisTags`
 * and their own keys (missing coordinates default to 0), within `epsilon`.
 */
export function designspaceLocationsMatch(
    left: DesignspaceLocation | undefined,
    right: DesignspaceLocation | undefined,
    axisTags: readonly string[],
    epsilon: number = 0
): boolean {
    if (!left || !right) {
        return false;
    }
    const tags = new Set<string>([
        ...axisTags,
        ...Object.keys(left),
        ...Object.keys(right)
    ]);
    for (const tag of tags) {
        const diff = Math.abs(Number(left[tag] ?? 0) - Number(right[tag] ?? 0));
        if (diff > epsilon) {
            return false;
        }
    }
    return true;
}
