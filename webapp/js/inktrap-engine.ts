/**
 * Automatic Inktraps — TypeScript config helpers & WASM bridge.
 *
 * Mirrors `counterpunch-core/src/inktrap.rs`. Settings live in
 * `font.format_specific['com.counterpunch.inktraps']` (and are mirrored into
 * `com.schriftgestalt.Glyphs.attr` for `.glyphs` round-trip).
 */

import { getRustDocBackend } from './rust-doc-store';
import { normalizeNodeTypeForRust } from './pen-engine';
import { lruGet, lruSet } from './type-guards';

export const INKTRAP_FORMAT_SPECIFIC_KEY = 'com.counterpunch.inktraps';
const GLYPHS_USER_DATA_KEY = 'com.schriftgestalt.Glyphs.userData';
const GLYPHS_ATTR_KEY = 'com.schriftgestalt.Glyphs.attr';

export interface StationInktrapOverride {
    depth?: number;
    endCapWidth?: number;
    angleThreshold?: number;
}

export interface InktrapConfig {
    enabled: boolean;
    angleThreshold: number;
    depth: number;
    endCapWidth: number;
    entryLength?: number;
    stations?: Record<string, StationInktrapOverride>;
}

export const DEFAULT_INKTRAP_CONFIG: InktrapConfig = {
    enabled: false,
    angleThreshold: 80,
    depth: 36,
    endCapWidth: 14
};

export interface InktrapContourNode {
    x: number;
    y: number;
    nodetype: string;
    smooth?: boolean;
}

export interface InktrapContour {
    nodes: InktrapContourNode[];
    closed: boolean;
}

function getFontFormatSpecific(
    font: unknown
): Record<string, unknown> | undefined {
    if (!font || typeof font !== 'object') return undefined;
    const f = font as {
        format_specific?: Record<string, unknown>;
        fontData?: { format_specific?: Record<string, unknown> };
    };
    return f.format_specific || f.fontData?.format_specific;
}

export function getInktrapConfig(font?: unknown): InktrapConfig {
    const target =
        font ??
        (typeof window !== 'undefined'
            ? (window as { currentFontModel?: unknown }).currentFontModel
            : undefined);
    const fs = getFontFormatSpecific(target);
    if (!fs) return { ...DEFAULT_INKTRAP_CONFIG };
    const rawInktrap =
        fs[INKTRAP_FORMAT_SPECIFIC_KEY] ??
        (fs[GLYPHS_USER_DATA_KEY] as Record<string, unknown> | undefined)?.[
            INKTRAP_FORMAT_SPECIFIC_KEY
        ] ??
        (fs[GLYPHS_ATTR_KEY] as Record<string, unknown> | undefined)?.[
            INKTRAP_FORMAT_SPECIFIC_KEY
        ];
    if (
        !rawInktrap ||
        typeof rawInktrap !== 'object' ||
        Array.isArray(rawInktrap)
    ) {
        return { ...DEFAULT_INKTRAP_CONFIG };
    }
    const wasm = getRustDocBackend() as {
        core_read_inktrap_config?: (fsJson: string) => string;
    };
    if (typeof wasm.core_read_inktrap_config === 'function') {
        try {
            const raw = wasm.core_read_inktrap_config(
                JSON.stringify({ [INKTRAP_FORMAT_SPECIFIC_KEY]: rawInktrap })
            );
            if (raw) return JSON.parse(raw) as InktrapConfig;
        } catch {
            // Fall through if WASM backend is unavailable in isolated unit tests.
        }
    }
    const raw = rawInktrap as Partial<InktrapConfig>;
    const stations: Record<string, StationInktrapOverride> = {};
    if (raw.stations && typeof raw.stations === 'object') {
        for (const [sid, ov] of Object.entries(raw.stations)) {
            if (!ov || typeof ov !== 'object') continue;
            const entry: StationInktrapOverride = {};
            if (typeof ov.depth === 'number' && Number.isFinite(ov.depth)) {
                entry.depth = ov.depth;
            }
            if (
                typeof ov.endCapWidth === 'number' &&
                Number.isFinite(ov.endCapWidth)
            ) {
                entry.endCapWidth = ov.endCapWidth;
            }
            if (
                typeof ov.angleThreshold === 'number' &&
                Number.isFinite(ov.angleThreshold)
            ) {
                entry.angleThreshold = ov.angleThreshold;
            }
            if (Object.keys(entry).length > 0) {
                stations[sid] = entry;
            }
        }
    }
    return {
        enabled: Boolean(raw.enabled),
        angleThreshold:
            typeof raw.angleThreshold === 'number' &&
            Number.isFinite(raw.angleThreshold)
                ? raw.angleThreshold
                : DEFAULT_INKTRAP_CONFIG.angleThreshold,
        depth:
            typeof raw.depth === 'number' && Number.isFinite(raw.depth)
                ? raw.depth
                : DEFAULT_INKTRAP_CONFIG.depth,
        endCapWidth:
            typeof raw.endCapWidth === 'number' &&
            Number.isFinite(raw.endCapWidth)
                ? raw.endCapWidth
                : DEFAULT_INKTRAP_CONFIG.endCapWidth,
        ...(typeof raw.entryLength === 'number' &&
        Number.isFinite(raw.entryLength)
            ? { entryLength: raw.entryLength }
            : {}),
        ...(Object.keys(stations).length > 0 ? { stations } : {})
    };
}

export function setInktrapConfig(font: unknown, config: InktrapConfig): void {
    if (!font || typeof font !== 'object') return;
    const f = font as {
        format_specific?: Record<string, unknown>;
        fontData?: { format_specific?: Record<string, unknown> };
    };
    const payload: InktrapConfig = {
        enabled: Boolean(config.enabled),
        angleThreshold: Math.max(10, Math.min(120, config.angleThreshold)),
        depth: Math.max(0, Math.min(200, config.depth)),
        endCapWidth: Math.max(0, Math.min(120, config.endCapWidth)),
        ...(typeof config.entryLength === 'number' &&
        Number.isFinite(config.entryLength)
            ? { entryLength: Math.max(8, Math.min(260, config.entryLength)) }
            : {}),
        ...(config.stations && Object.keys(config.stations).length > 0
            ? { stations: config.stations }
            : {})
    };
    const writeTo = (fs: Record<string, unknown>) => {
        fs[INKTRAP_FORMAT_SPECIFIC_KEY] = payload;
        const userData =
            (fs[GLYPHS_USER_DATA_KEY] as Record<string, unknown> | undefined) ??
            {};
        userData[INKTRAP_FORMAT_SPECIFIC_KEY] = payload;
        fs[GLYPHS_USER_DATA_KEY] = userData;
    };
    if (!f.format_specific) f.format_specific = {};
    writeTo(f.format_specific);
    if (f.fontData) {
        if (!f.fontData.format_specific) f.fontData.format_specific = {};
        if (f.fontData.format_specific !== f.format_specific) {
            writeTo(f.fontData.format_specific);
        }
    }
    invalidateInktrapEvalCache();
}

const EVAL_CACHE = new Map<string, InktrapContour[]>();
const EVAL_CACHE_LIMIT = 64;

export function invalidateInktrapEvalCache(): void {
    EVAL_CACHE.clear();
}

if (
    typeof window !== 'undefined' &&
    typeof window.addEventListener === 'function'
) {
    window.addEventListener('fontLoaded', invalidateInktrapEvalCache);
}

function hashInktrapCacheKey(
    inputJson: string,
    stationId: string | null
): string {
    let h1 = 0x811c9dc5;
    let h2 = 0x01000193;
    for (let i = 0; i < inputJson.length; i += 1) {
        const ch = inputJson.charCodeAt(i);
        h1 ^= ch;
        h1 = Math.imul(h1, 0x01000193);
        h2 ^= ch + (i & 0xff);
        h2 = Math.imul(h2, 0x85ebca6b);
    }
    return `${stationId ?? ''}\0${inputJson.length}:${(h1 >>> 0).toString(36)}:${(h2 >>> 0).toString(36)}`;
}

type InktrapWasmBackend = {
    evaluate_inktraps_json?: (inputJson: string) => string;
};

function getWasmInktrapEvaluator():
    ((inputJson: string) => string) | undefined {
    try {
        const backend =
            getRustDocBackend() as unknown as InktrapWasmBackend | null;
        if (typeof backend?.evaluate_inktraps_json === 'function') {
            return backend.evaluate_inktraps_json.bind(backend);
        }
    } catch {
        // Ignore if WASM backend not yet initialized
    }
    return undefined;
}

export function applyInktrapsToContours(
    contours: InktrapContour[],
    font?: unknown,
    stationId?: string | null
): InktrapContour[] {
    if (!contours.length) return contours;
    const cfg = getInktrapConfig(font);
    if (!cfg.enabled) return contours;
    const evalFn = getWasmInktrapEvaluator();
    if (!evalFn) return contours;

    const normalizedContours = contours.map((c) => ({
        closed: Boolean(c.closed),
        nodes: c.nodes.map((n) => ({
            x: n.x,
            y: n.y,
            nodetype: normalizeNodeTypeForRust(n.nodetype),
            smooth: Boolean(n.smooth)
        }))
    }));

    const inputJson = JSON.stringify({
        contours: normalizedContours,
        config: cfg,
        stationId: stationId ?? null
    });
    const cacheKey = hashInktrapCacheKey(inputJson, stationId ?? null);
    const cached = lruGet(EVAL_CACHE, cacheKey);
    if (cached) return cached;

    try {
        const outJson = evalFn(inputJson);
        const parsed = JSON.parse(outJson) as { contours?: InktrapContour[] };
        if (Array.isArray(parsed?.contours) && parsed.contours.length > 0) {
            lruSet(EVAL_CACHE, cacheKey, parsed.contours, EVAL_CACHE_LIMIT);
            return parsed.contours;
        }
    } catch {
        // Fallback cleanly to unmodified contours
    }
    return contours;
}
