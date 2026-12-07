// Design utilities for color manipulation and visual styling

import { Logger } from './logger';

const console = new Logger('Design');

function parseRgbaOrHex(
    colorString: string
): { r: number; g: number; b: number; a: number } | null {
    const rgbaMatch = colorString.match(
        /rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?\)/
    );
    if (rgbaMatch) {
        return {
            r: parseInt(rgbaMatch[1]),
            g: parseInt(rgbaMatch[2]),
            b: parseInt(rgbaMatch[3]),
            a: rgbaMatch[4] !== undefined ? parseFloat(rgbaMatch[4]) : 1
        };
    }
    const hexMatch = colorString.match(/^#([0-9a-fA-F]{6})$/);
    if (hexMatch) {
        const hex = hexMatch[1];
        return {
            r: parseInt(hex.substr(0, 2), 16),
            g: parseInt(hex.substr(2, 2), 16),
            b: parseInt(hex.substr(4, 2), 16),
            a: 1
        };
    }
    return null;
}

/**
 * Adjusts a color's hue and lightness
 * @param {string} colorString - Color in rgba(), rgb(), or hex format
 * @param {number} hueDegrees - Degrees to shift hue on color wheel (-360 to 360)
 * @param {number} lightnessPercent - Percentage to adjust lightness (-100 to 100, negative makes darker)
 * @returns {string} Color in rgba() format
 */
export function adjustColorHueAndLightness(
    colorString: string,
    hueDegrees: number,
    lightnessPercent: number
): string {
    const parsed = parseRgbaOrHex(colorString);
    if (!parsed) {
        return colorString; // Can't parse, return original
    }
    const r = parsed.r / 255;
    const g = parsed.g / 255;
    const b = parsed.b / 255;
    const a = parsed.a;

    // Convert RGB to HSL
    const max = Math.max(r, g, b);
    const min = Math.min(r, g, b);
    let h,
        s,
        l = (max + min) / 2;

    if (max === min) {
        h = s = 0; // achromatic
    } else {
        const d = max - min;
        s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
        switch (max) {
            case r:
                h = ((g - b) / d + (g < b ? 6 : 0)) / 6;
                break;
            case g:
                h = ((b - r) / d + 2) / 6;
                break;
            case b:
                h = ((r - g) / d + 4) / 6;
                break;
        }
    }

    // Shift hue
    h = (h! + hueDegrees / 360) % 1;
    if (h < 0) h += 1;

    // Adjust lightness (negative percentage makes it darker)
    l = Math.max(0, Math.min(1, l * (1 + lightnessPercent / 100)));

    // Convert HSL back to RGB
    let r2, g2, b2;
    if (s === 0) {
        r2 = g2 = b2 = l; // achromatic
    } else {
        const hue2rgb = (p: number, q: number, t: number): number => {
            if (t < 0) t += 1;
            if (t > 1) t -= 1;
            if (t < 1 / 6) return p + (q - p) * 6 * t;
            if (t < 1 / 2) return q;
            if (t < 2 / 3) return p + (q - p) * (2 / 3 - t) * 6;
            return p;
        };
        const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
        const p = 2 * l - q;
        r2 = hue2rgb(p, q, h + 1 / 3);
        g2 = hue2rgb(p, q, h);
        b2 = hue2rgb(p, q, h - 1 / 3);
    }

    // Return as rgba string
    return `rgba(${Math.round(r2 * 255)}, ${Math.round(g2 * 255)}, ${Math.round(b2 * 255)}, ${a})`;
}

/**
 * Desaturates a color to grayscale
 * @param {string} colorString - Color in rgba(), rgb(), or hex format
 * @returns {string} Desaturated color in rgba() format
 */
export function desaturateColor(colorString: string): string {
    const parsed = parseRgbaOrHex(colorString);
    if (!parsed) {
        return colorString; // Can't parse, return original
    }
    const { r, g, b, a } = parsed;

    // Convert to grayscale using luminance formula
    const gray = Math.round(0.299 * r + 0.587 * g + 0.114 * b);

    // Return as rgba string
    return `rgba(${gray}, ${gray}, ${gray}, ${a})`;
}

/**
 * Converts any color format to rgba() string
 * Handles: 8-digit hex (#RRGGBBAA), 6-digit hex (#RRGGBB), rgba(), rgb()
 * @param {string} colorString - Color in various formats
 * @returns {string} Color in rgba() format
 */
export function toRgba(colorString: string): string {
    // Already rgba() - return as-is
    if (colorString.startsWith('rgba(')) {
        return colorString;
    }

    // rgb() - convert to rgba with alpha=1
    const rgbMatch = colorString.match(/rgb\((\d+),\s*(\d+),\s*(\d+)\)/);
    if (rgbMatch) {
        const r = parseInt(rgbMatch[1]);
        const g = parseInt(rgbMatch[2]);
        const b = parseInt(rgbMatch[3]);
        return `rgba(${r}, ${g}, ${b}, 1)`;
    }

    // 8-digit hex with alpha (#RRGGBBAA)
    const hex8Match = colorString.match(/^#([0-9a-fA-F]{8})$/);
    if (hex8Match) {
        const hex = hex8Match[1];
        const r = parseInt(hex.substr(0, 2), 16);
        const g = parseInt(hex.substr(2, 2), 16);
        const b = parseInt(hex.substr(4, 2), 16);
        const a = parseInt(hex.substr(6, 2), 16) / 255;
        return `rgba(${r}, ${g}, ${b}, ${a.toFixed(3)})`;
    }

    // 6-digit hex (#RRGGBB) - alpha=1
    const hex6Match = colorString.match(/^#([0-9a-fA-F]{6})$/);
    if (hex6Match) {
        const hex = hex6Match[1];
        const r = parseInt(hex.substr(0, 2), 16);
        const g = parseInt(hex.substr(2, 2), 16);
        const b = parseInt(hex.substr(4, 2), 16);
        return `rgba(${r}, ${g}, ${b}, 1)`;
    }

    // 3-digit hex (#RGB) - alpha=1
    const hex3Match = colorString.match(/^#([0-9a-fA-F]{3})$/);
    if (hex3Match) {
        const hex = hex3Match[1];
        const r = parseInt(hex[0] + hex[0], 16);
        const g = parseInt(hex[1] + hex[1], 16);
        const b = parseInt(hex[2] + hex[2], 16);
        return `rgba(${r}, ${g}, ${b}, 1)`;
    }

    // 4-digit hex with alpha (#RGBA)
    const hex4Match = colorString.match(/^#([0-9a-fA-F]{4})$/);
    if (hex4Match) {
        const hex = hex4Match[1];
        const r = parseInt(hex[0] + hex[0], 16);
        const g = parseInt(hex[1] + hex[1], 16);
        const b = parseInt(hex[2] + hex[2], 16);
        const a = parseInt(hex[3] + hex[3], 16) / 255;
        return `rgba(${r}, ${g}, ${b}, ${a.toFixed(3)})`;
    }

    // Can't parse, return original
    return colorString;
}

const RGBA_CHANNELS = /rgba\((\d+),\s*(\d+),\s*(\d+),\s*([\d.]+)\)/;

/**
 * Linear mix of two colors in sRGB. `t` is 0 at `from`, 1 at `to`.
 */
export function mixColors(from: string, to: string, t: number): string {
    const fromMatch = toRgba(from).match(RGBA_CHANNELS);
    const toMatch = toRgba(to).match(RGBA_CHANNELS);
    if (!fromMatch || !toMatch) {
        return t < 0.5 ? from : to;
    }
    const mix = (a: number, b: number): number => a + (b - a) * t;
    const r = Math.round(
        mix(parseInt(fromMatch[1], 10), parseInt(toMatch[1], 10))
    );
    const g = Math.round(
        mix(parseInt(fromMatch[2], 10), parseInt(toMatch[2], 10))
    );
    const b = Math.round(
        mix(parseInt(fromMatch[3], 10), parseInt(toMatch[3], 10))
    );
    const a = mix(parseFloat(fromMatch[4]), parseFloat(toMatch[4]));
    return `rgba(${r}, ${g}, ${b}, ${a})`;
}

// Export for module use (Node.js/Jest)
if (typeof module !== 'undefined' && module.exports) {
    module.exports = {
        adjustColorHueAndLightness,
        desaturateColor,
        mixColors,
        toRgba
    };
}
