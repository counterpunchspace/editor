/**
 * Shared metrics-key grammar parser used by both live metrics-key evaluation
 * (`babelfont-model.ts`) and cloud sparse-hydration dependency indexing
 * (`filesystem-plugins/cloud-font-deps.ts`).
 */

export type ParsedMetricsKey =
    | {
          kind: 'constant';
          value: number;
          referencedGlyphNames: string[];
      }
    | {
          kind: 'automatic-offset';
          delta: number;
          referencedGlyphNames: string[];
      }
    | {
          kind: 'reference';
          glyphName: string | null;
          mirror: boolean;
          offsetY: number | null;
          operation: {
              operator: '+' | '-' | '*' | '/';
              value: number;
          } | null;
          referencedGlyphNames: string[];
      };

const METRICS_KEY_SUFFIX_OPERATORS = new Set(['@', '+', '-', '*', '/']);

export type GlyphNameLookup =
    ReadonlySet<string> | ReadonlyMap<string, unknown> | readonly string[];

export function isPlainNumericText(value: string): boolean {
    return /^[+-]?\d+(?:\.\d+)?$/.test(value.trim());
}

export function matchGlyphNamePrefix(
    glyphNames: GlyphNameLookup,
    text: string
): { glyphName: string; rest: string } | null {
    if (!Array.isArray(glyphNames)) {
        const lookup = glyphNames as
            ReadonlySet<string> | ReadonlyMap<string, unknown>;
        if (!text) {
            return null;
        }
        if (lookup.has(text)) {
            return { glyphName: text, rest: '' };
        }
        // Scan right-to-left so glyph names containing operator characters
        // (e.g. `-`, `+`) still match the longest valid glyph-name prefix.
        for (let i = text.length - 1; i > 0; i -= 1) {
            if (!METRICS_KEY_SUFFIX_OPERATORS.has(text[i])) {
                continue;
            }
            const candidate = text.slice(0, i);
            if (lookup.has(candidate)) {
                return { glyphName: candidate, rest: text.slice(i) };
            }
        }
        return null;
    }
    let bestMatch: { glyphName: string; rest: string } | null = null;
    for (const glyphName of glyphNames) {
        if (!glyphName) {
            continue;
        }
        if (text === glyphName) {
            return { glyphName, rest: '' };
        }
        if (bestMatch && glyphName.length <= bestMatch.glyphName.length) {
            continue;
        }
        const nextChar = text[glyphName.length];
        if (
            text.startsWith(glyphName) &&
            METRICS_KEY_SUFFIX_OPERATORS.has(nextChar)
        ) {
            bestMatch = { glyphName, rest: text.slice(glyphName.length) };
        }
    }
    return bestMatch;
}

export function parseMetricsKeyText(
    rawKey: string,
    glyphNames: GlyphNameLookup
): ParsedMetricsKey | { error: string } {
    let input = rawKey.trim();
    if (!input) {
        return { error: 'Empty metrics key' };
    }

    if (input.startsWith('==')) {
        input = input.slice(1);
    }

    if (isPlainNumericText(input)) {
        return {
            kind: 'constant',
            value: Number(input),
            referencedGlyphNames: []
        };
    }

    if (/^=\d+(?:\.\d+)?$/.test(input)) {
        return {
            kind: 'constant',
            value: Number(input.slice(1)),
            referencedGlyphNames: []
        };
    }

    if (/^=[+-]\d+(?:\.\d+)?$/.test(input)) {
        return {
            kind: 'automatic-offset',
            delta: Number(input.slice(1)),
            referencedGlyphNames: []
        };
    }

    let body = input.startsWith('=') ? input.slice(1) : input;
    let mirror = false;
    if (body.startsWith('|')) {
        mirror = true;
        body = body.slice(1);
    }

    if (!body) {
        return {
            kind: 'reference',
            glyphName: null,
            mirror,
            offsetY: null,
            operation: null,
            referencedGlyphNames: []
        };
    }

    const prefixMatch = matchGlyphNamePrefix(glyphNames, body);
    if (!prefixMatch) {
        return { error: `Unknown glyph reference in metrics key: ${rawKey}` };
    }

    let rest = prefixMatch.rest;
    let offsetY: number | null = null;
    let operation: { operator: '+' | '-' | '*' | '/'; value: number } | null =
        null;

    if (rest.startsWith('@')) {
        const offsetMatch = rest.match(/^@([+-]?\d+(?:\.\d+)?)(.*)$/);
        if (!offsetMatch) {
            return {
                error: `Invalid baseline offset in metrics key: ${rawKey}`
            };
        }
        offsetY = Number(offsetMatch[1]);
        rest = offsetMatch[2] || '';
    }

    if (rest) {
        const operationMatch = rest.match(/^([+\-*/])([+-]?\d+(?:\.\d+)?)$/);
        if (!operationMatch) {
            return {
                error: `Invalid calculation suffix in metrics key: ${rawKey}`
            };
        }
        operation = {
            operator: operationMatch[1] as '+' | '-' | '*' | '/',
            value: Number(operationMatch[2])
        };
    }

    return {
        kind: 'reference',
        glyphName: prefixMatch.glyphName,
        mirror,
        offsetY,
        operation,
        referencedGlyphNames: [prefixMatch.glyphName]
    };
}
