import { getRustDocBackend } from '../rust-doc-store';
import { shapesToSvgPathData } from '../ui/font-diff-panel/glyph-outline-svg';
import type { FontPreviewMode } from '../ui/font-diff-panel/font-preview-card';

export interface RenderCompiledFontOptions {
    text?: string;
    glyphNames?: string[];
    variationLocation?: Record<string, number>;
    features?: Record<string, boolean>;
    mode?: FontPreviewMode;
    showGuides?: boolean;
}

export interface RenderedFontSvgResult {
    svg: string;
    glyphCount: number;
    notdefCount: number;
    width: number;
    height: number;
    fingerprint: string;
}

export interface RenderedComparisonFontSvgs {
    after: RenderedFontSvgResult;
    before: RenderedFontSvgResult | null;
    hasBeforeAfter: boolean;
}

interface CollectedCompiledFontPaths {
    pathElements: string[];
    fingerprint: string;
    totalWidth: number;
    glyphCount: number;
    notdefCount: number;
}

function fmt(n: number): string {
    return Number(n.toFixed(2)).toString();
}

function buildFeatureList(features?: Record<string, boolean>): string[] {
    if (!features) return [];
    const out: string[] = [];
    for (const [tag, enabled] of Object.entries(features)) {
        if (!tag || tag.length !== 4) continue;
        out.push(enabled ? `+${tag}` : `-${tag}`);
    }
    return out;
}

function collectCompiledFontPaths(
    ttfBytes: Uint8Array,
    options: RenderCompiledFontOptions
): CollectedCompiledFontPaths {
    const backend = getRustDocBackend() as unknown as {
        harfrust_create_font?: (bytes: Uint8Array) => number;
        harfrust_set_variations?: (fontId: number, json: string) => void;
        harfrust_shape?: (
            fontId: number,
            text: string,
            featuresJson: string,
            dir?: string,
            script?: string,
            lang?: string
        ) => Int32Array;
        harfrust_glyph_to_path?: (fontId: number, gid: number) => string;
        harfrust_glyph_h_advance?: (fontId: number, gid: number) => number;
        harfrust_glyph_order?: (fontId: number) => string[];
        harfrust_destroy_font?: (fontId: number) => void;
    };

    if (
        typeof backend.harfrust_create_font !== 'function' ||
        typeof backend.harfrust_glyph_to_path !== 'function' ||
        typeof backend.harfrust_destroy_font !== 'function'
    ) {
        throw new Error('Rust harfrust SVG renderer is unavailable.');
    }

    const mode: FontPreviewMode = options.mode ?? 'specimen';
    const fontId = backend.harfrust_create_font(ttfBytes);
    try {
        if (
            options.variationLocation &&
            Object.keys(options.variationLocation).length > 0 &&
            typeof backend.harfrust_set_variations === 'function'
        ) {
            backend.harfrust_set_variations(
                fontId,
                JSON.stringify(options.variationLocation)
            );
        }

        const pathElements: string[] = [];
        const fingerprintParts: string[] = [];
        let cursorX = 0;
        let glyphCount = 0;
        let notdefCount = 0;

        if (
            Array.isArray(options.glyphNames) &&
            options.glyphNames.length > 0 &&
            typeof backend.harfrust_glyph_order === 'function'
        ) {
            const order = backend.harfrust_glyph_order(fontId);
            const gidByName = new Map<string, number>();
            order.forEach((name, idx) => gidByName.set(name, idx));
            const cellAdvance = 1100;
            for (const gname of options.glyphNames) {
                const gid = gidByName.get(gname);
                if (gid === undefined) continue;
                const d = backend.harfrust_glyph_to_path(fontId, gid);
                const adv =
                    typeof backend.harfrust_glyph_h_advance === 'function'
                        ? backend.harfrust_glyph_h_advance(fontId, gid)
                        : 600;
                const xPos = cursorX;
                if (d) {
                    pathElements.push(
                        `<path class="font-preview-glyph-path" d="${d}" transform="translate(${fmt(xPos)},0) scale(1,-1)" />`
                    );
                }
                fingerprintParts.push(`${gname}:${fmt(xPos)}:${fmt(adv)}:${d}`);
                cursorX +=
                    mode === 'glyph-grid'
                        ? Math.max(cellAdvance, adv + 120)
                        : adv;
                glyphCount += 1;
            }
        } else {
            const text = options.text ?? '';
            if (
                text.length > 0 &&
                typeof backend.harfrust_shape === 'function'
            ) {
                const feats = buildFeatureList(options.features);
                const packed = backend.harfrust_shape(
                    fontId,
                    text,
                    feats.join(','),
                    '',
                    '',
                    ''
                );
                for (let i = 0; i + 5 < packed.length; i += 6) {
                    const gid = packed[i]!;
                    if (gid === 0) notdefCount += 1;
                    const ax = packed[i + 2]!;
                    const dx = packed[i + 4]!;
                    const dy = packed[i + 5]!;
                    const d = backend.harfrust_glyph_to_path(fontId, gid);
                    const x = cursorX + dx;
                    const y = -dy;
                    if (d) {
                        pathElements.push(
                            `<path class="font-preview-glyph-path" d="${d}" transform="translate(${fmt(x)},${fmt(y)}) scale(1,-1)" />`
                        );
                    }
                    fingerprintParts.push(
                        `${gid}:${fmt(x)}:${fmt(y)}:${ax}:${d}`
                    );
                    cursorX += ax;
                    glyphCount += 1;
                }
            }
        }

        return {
            pathElements,
            fingerprint: fingerprintParts.join('|'),
            totalWidth: Math.max(cursorX, 500),
            glyphCount,
            notdefCount
        };
    } finally {
        backend.harfrust_destroy_font(fontId);
    }
}

function buildCompiledFontSvg(
    collected: CollectedCompiledFontPaths,
    sharedTotalWidth: number,
    showGuides: boolean
): RenderedFontSvgResult {
    const padX = 140;
    const ascender = 950;
    const descender = 300;
    const vbX = -padX;
    const vbY = -ascender;
    const vbW = sharedTotalWidth + padX * 2;
    const vbH = ascender + descender;

    const guides: string[] = [];
    if (showGuides) {
        guides.push(
            `<line class="font-preview-guide-baseline" x1="${fmt(vbX)}" y1="0" x2="${fmt(vbX + vbW)}" y2="0" />`
        );
        guides.push(
            `<line class="font-preview-guide-metric" x1="0" y1="${fmt(vbY)}" x2="0" y2="${fmt(vbY + vbH)}" />`
        );
        guides.push(
            `<line class="font-preview-guide-metric" x1="${fmt(collected.totalWidth)}" y1="${fmt(vbY)}" x2="${fmt(collected.totalWidth)}" y2="${fmt(vbY + vbH)}" />`
        );
    }

    const svg = `<svg class="font-preview-svg" xmlns="http://www.w3.org/2000/svg" viewBox="${fmt(vbX)} ${fmt(vbY)} ${fmt(vbW)} ${fmt(vbH)}" preserveAspectRatio="xMidYMid meet" role="img" aria-label="Rendered font preview">${guides.join('')}${collected.pathElements.join('')}</svg>`;
    return {
        svg,
        glyphCount: collected.glyphCount,
        notdefCount: collected.notdefCount,
        width: Math.round(vbW),
        height: Math.round(vbH),
        fingerprint: collected.fingerprint
    };
}

/**
 * Render compiled TTF/OTF bytes into a crisp SVG specimen or glyph grid using
 * the pure-Rust `harfrust` + `skrifa` WASM exports.
 */
export function renderCompiledFontToSvg(
    ttfBytes: Uint8Array,
    options: RenderCompiledFontOptions
): RenderedFontSvgResult {
    const collected = collectCompiledFontPaths(ttfBytes, options);
    return buildCompiledFontSvg(
        collected,
        collected.totalWidth,
        options.showGuides !== false
    );
}

/**
 * Render both the modified (`afterBytes`) and unaltered baseline (`beforeBytes`)
 * fonts using a single unified `viewBox` so overlay and stacked comparisons
 * align pixel-for-pixel across every mode.
 */
export function renderComparisonFontSvgs(
    afterBytes: Uint8Array,
    beforeBytes: Uint8Array | null,
    options: RenderCompiledFontOptions
): RenderedComparisonFontSvgs {
    const afterCollected = collectCompiledFontPaths(afterBytes, options);
    const showGuides = options.showGuides !== false;
    if (!beforeBytes) {
        return {
            after: buildCompiledFontSvg(
                afterCollected,
                afterCollected.totalWidth,
                showGuides
            ),
            before: null,
            hasBeforeAfter: false
        };
    }

    const beforeCollected = collectCompiledFontPaths(beforeBytes, options);
    const sharedTotalWidth = Math.max(
        afterCollected.totalWidth,
        beforeCollected.totalWidth
    );
    const after = buildCompiledFontSvg(
        afterCollected,
        sharedTotalWidth,
        showGuides
    );
    if (beforeCollected.fingerprint === afterCollected.fingerprint) {
        return { after, before: null, hasBeforeAfter: false };
    }
    const before = buildCompiledFontSvg(
        beforeCollected,
        sharedTotalWidth,
        showGuides
    );
    return { after, before, hasBeforeAfter: true };
}

/**
 * Render source Babelfont shapes for a list of drawings into an outlines SVG
 * (showing contour strokes, origin, baseline, and advance widths).
 */
export function renderSourceOutlinesToSvg(
    drawings: ReadonlyArray<{
        name: string;
        width: number;
        shapes: readonly unknown[];
    }>
): RenderedFontSvgResult {
    let cursorX = 0;
    const parts: string[] = [];
    const fp: string[] = [];
    for (const d of drawings) {
        const pathData = shapesToSvgPathData(d.shapes);
        if (pathData.hasPaths) {
            parts.push(
                `<path d="${pathData.d}" transform="translate(${fmt(cursorX)},0)" fill="currentColor" fill-opacity="0.18" stroke="currentColor" stroke-width="1.5" vector-effect="non-scaling-stroke" />`
            );
        }
        fp.push(`${d.name}:${d.width}:${pathData.d}`);
        cursorX += Math.max(d.width || 600, 400) + 120;
    }
    const totalWidth = Math.max(cursorX, 500);
    const vbX = -100;
    const vbY = -950;
    const vbW = totalWidth + 200;
    const vbH = 1250;
    const baseline = `<line x1="${fmt(vbX)}" y1="0" x2="${fmt(vbX + vbW)}" y2="0" stroke="currentColor" stroke-opacity="0.3" stroke-width="2" vector-effect="non-scaling-stroke" />`;
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${fmt(vbX)} ${fmt(vbY)} ${fmt(vbW)} ${fmt(vbH)}" preserveAspectRatio="xMidYMid meet" role="img" aria-label="Glyph outlines">${baseline}${parts.join('')}</svg>`;
    return {
        svg,
        glyphCount: drawings.length,
        notdefCount: 0,
        width: Math.round(vbW),
        height: Math.round(vbH),
        fingerprint: fp.join('|')
    };
}

/**
 * Rasterize an SVG string to a bounded PNG data URL via an offscreen canvas
 * for LLM vision inspection (`inspect_rendered_font`).
 */
export async function renderSvgToPngDataUrl(
    svg: string,
    maxWidth = 1024,
    maxHeight = 512
): Promise<string> {
    const boundedW = Math.max(64, Math.min(1024, Math.round(maxWidth)));
    const boundedH = Math.max(64, Math.min(1024, Math.round(maxHeight)));
    const inlineStyle =
        '<style>.font-preview-glyph-path{fill:#111111}.font-preview-guide-baseline{stroke:#999999;stroke-width:1.5;vector-effect:non-scaling-stroke}.font-preview-guide-metric{stroke:#cccccc;stroke-width:1;vector-effect:non-scaling-stroke}</style>';
    const themedSvg = svg
        .replace(/currentColor/g, '#111111')
        .replace(/(<svg\b[^>]*>)/, `$1${inlineStyle}`);
    const blob = new Blob([themedSvg], { type: 'image/svg+xml;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    try {
        const img = new Image();
        await new Promise<void>((resolve, reject) => {
            img.onload = () => resolve();
            img.onerror = () =>
                reject(new Error('Failed to rasterize rendered font SVG.'));
            img.src = url;
        });
        const canvas = document.createElement('canvas');
        canvas.width = boundedW;
        canvas.height = boundedH;
        const ctx = canvas.getContext('2d');
        if (!ctx) {
            throw new Error('2D canvas context is unavailable.');
        }
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, boundedW, boundedH);
        ctx.drawImage(img, 0, 0, boundedW, boundedH);
        return canvas.toDataURL('image/png');
    } finally {
        URL.revokeObjectURL(url);
    }
}
