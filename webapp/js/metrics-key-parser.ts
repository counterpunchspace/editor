/**
 * Thin TypeScript wrapper over `counterpunch-core::metrics::parse_metrics_key_with_glyphs`.
 */

import { getRustDocBackend } from './rust-doc-store';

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
    if (!text) {
        return null;
    }
    const lookup: ReadonlySet<string> | ReadonlyMap<string, unknown> =
        Array.isArray(glyphNames)
            ? new Set(glyphNames)
            : (glyphNames as
                  ReadonlySet<string> | ReadonlyMap<string, unknown>);
    if (lookup.has(text)) {
        return { glyphName: text, rest: '' };
    }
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

export function parseMetricsKeyText(
    rawKey: string,
    glyphNames: GlyphNameLookup
): ParsedMetricsKey | { error: string } {
    const trimmed = rawKey.trim();
    if (!trimmed) {
        return { error: 'Empty metrics key' };
    }
    const names: readonly string[] = Array.isArray(glyphNames)
        ? glyphNames
        : Array.from(
              (
                  glyphNames as
                      ReadonlySet<string> | ReadonlyMap<string, unknown>
              ).keys()
          );
    const backend = getRustDocBackend();
    const parsed = JSON.parse(
        backend.core_parse_metrics_key!(rawKey, JSON.stringify(names))
    ) as ParsedMetricsKey | { error: string };
    if ('error' in parsed) {
        let body = trimmed.startsWith('==')
            ? trimmed.slice(2)
            : trimmed.startsWith('=')
              ? trimmed.slice(1)
              : trimmed;
        if (body.startsWith('|')) {
            body = body.slice(1);
        }
        if (body && !matchGlyphNamePrefix(glyphNames, body)) {
            return {
                error: `Unknown glyph reference in metrics key: ${rawKey}`
            };
        }
    }
    return parsed;
}
