/**
 * Thin facade over the canonical Rust SFNT table reader
 * (`babelfont-fontc-build/src/font_reader.rs`, backed by `read-fonts` / `skrifa`).
 *
 * Zero JS binary SFNT parsing — all `maxp`, `post`, `fvar`, `name`, `GSUB`,
 * and `GPOS` introspection runs in Rust WASM.
 */

import { getRustDocBackend } from './rust-doc-store';

export function get_glyph_name(fontBytes: Uint8Array, glyphId: number): string {
    return getRustDocBackend().get_glyph_name!(fontBytes, glyphId);
}

export function get_glyph_order(fontBytes: Uint8Array): string[] {
    return getRustDocBackend().get_glyph_order!(fontBytes);
}

export function get_font_axes(fontBytes: Uint8Array): string {
    return getRustDocBackend().get_font_axes!(fontBytes);
}

export function get_font_features_with_tables(fontBytes: Uint8Array): string {
    return getRustDocBackend().get_font_features_with_tables!(fontBytes);
}

export function get_font_language_systems(fontBytes: Uint8Array): string {
    const fn = getRustDocBackend().get_font_language_systems;
    return typeof fn === 'function' ? fn(fontBytes) : '{}';
}

export function get_stylistic_set_names(fontBytes: Uint8Array): string {
    return getRustDocBackend().get_stylistic_set_names!(fontBytes);
}
