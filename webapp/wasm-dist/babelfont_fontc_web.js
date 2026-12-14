/* @ts-self-types="./babelfont_fontc_web.d.ts" */

/**
 * Adds an axis and copies existing masters along it in one batch: one core
 * update (axes, masters, instances) plus one transaction per glyph that
 * writes all of that glyph's new and adjusted layers.
 * @param {string} plan_json
 * @returns {any}
 */
export function add_axis_with_master_copies_yjs(plan_json) {
    const ptr0 = passStringToWasm0(plan_json, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
    const len0 = WASM_VECTOR_LEN;
    const ret = wasm.add_axis_with_master_copies_yjs(ptr0, len0);
    if (ret[2]) {
        throw takeFromExternrefTable0(ret[1]);
    }
    return takeFromExternrefTable0(ret[0]);
}

/**
 * @param {string} master_json
 * @returns {any}
 */
export function add_master_with_interpolated_layers_yjs(master_json) {
    const ptr0 = passStringToWasm0(master_json, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
    const len0 = WASM_VECTOR_LEN;
    const ret = wasm.add_master_with_interpolated_layers_yjs(ptr0, len0);
    if (ret[2]) {
        throw takeFromExternrefTable0(ret[1]);
    }
    return takeFromExternrefTable0(ret[0]);
}

/**
 * Point the live-drag preview compile lane at the already-primed
 * authoritative layout closure. Visual edits must not re-compute the closed
 * glyph set; a cold preview sentinel after overlay-clear would otherwise
 * rebuild a different subset and scramble HarfBuzz glyph IDs.
 * @returns {boolean}
 */
export function adopt_preview_layout_closure_from_last() {
    const ret = wasm.adopt_preview_layout_closure_from_last();
    return ret !== 0;
}

/**
 * Apply live-drag layer replacements to a transient preview overlay. This
 * keeps the authoritative Rust Y.Doc and committed caches untouched until
 * mouseup sends the real bridge packet through `apply_yjs_update`.
 * @param {string} layer_updates_json
 * @param {string} update_metadata_json
 * @returns {string}
 */
export function apply_preview_layer_overlay(layer_updates_json, update_metadata_json) {
    let deferred4_0;
    let deferred4_1;
    try {
        const ptr0 = passStringToWasm0(layer_updates_json, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        const ptr1 = passStringToWasm0(update_metadata_json, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len1 = WASM_VECTOR_LEN;
        const ret = wasm.apply_preview_layer_overlay(ptr0, len0, ptr1, len1);
        var ptr3 = ret[0];
        var len3 = ret[1];
        if (ret[3]) {
            ptr3 = 0; len3 = 0;
            throw takeFromExternrefTable0(ret[2]);
        }
        deferred4_0 = ptr3;
        deferred4_1 = len3;
        return getStringFromWasm0(ptr3, len3);
    } finally {
        wasm.__wbindgen_free(deferred4_0, deferred4_1, 1);
    }
}

/**
 * Stage `PREVIEW_OVERLAY` directly from `SHARED_PREVIEW_GLYPHS` in shared WASM
 * memory, avoiding JS proxy reads, `normalizeDrawingForRust`, `postMessage`
 * structured-cloning of layer geometry, and worker `JSON.stringify`.
 * @param {string} targets_json
 * @param {string} update_metadata_json
 * @returns {string}
 */
export function apply_shared_preview_layer_overlay(targets_json, update_metadata_json) {
    let deferred4_0;
    let deferred4_1;
    try {
        const ptr0 = passStringToWasm0(targets_json, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        const ptr1 = passStringToWasm0(update_metadata_json, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len1 = WASM_VECTOR_LEN;
        const ret = wasm.apply_shared_preview_layer_overlay(ptr0, len0, ptr1, len1);
        var ptr3 = ret[0];
        var len3 = ret[1];
        if (ret[3]) {
            ptr3 = 0; len3 = 0;
            throw takeFromExternrefTable0(ret[2]);
        }
        deferred4_0 = ptr3;
        deferred4_1 = len3;
        return getStringFromWasm0(ptr3, len3);
    } finally {
        wasm.__wbindgen_free(deferred4_0, deferred4_1, 1);
    }
}

/**
 * @param {Uint8Array} update
 * @param {string} update_metadata_json
 * @returns {string}
 */
export function apply_yjs_update(update, update_metadata_json) {
    let deferred4_0;
    let deferred4_1;
    try {
        const ptr0 = passArray8ToWasm0(update, wasm.__wbindgen_malloc);
        const len0 = WASM_VECTOR_LEN;
        const ptr1 = passStringToWasm0(update_metadata_json, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len1 = WASM_VECTOR_LEN;
        const ret = wasm.apply_yjs_update(ptr0, len0, ptr1, len1);
        var ptr3 = ret[0];
        var len3 = ret[1];
        if (ret[3]) {
            ptr3 = 0; len3 = 0;
            throw takeFromExternrefTable0(ret[2]);
        }
        deferred4_0 = ptr3;
        deferred4_1 = len3;
        return getStringFromWasm0(ptr3, len3);
    } finally {
        wasm.__wbindgen_free(deferred4_0, deferred4_1, 1);
    }
}

/**
 * Destructive linesweeper boolean on closed path JSON. Independent of Fip001Boolean.
 * @param {string} op
 * @param {string} paths_json
 * @returns {string}
 */
export function boolean_op_paths(op, paths_json) {
    let deferred4_0;
    let deferred4_1;
    try {
        const ptr0 = passStringToWasm0(op, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        const ptr1 = passStringToWasm0(paths_json, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len1 = WASM_VECTOR_LEN;
        const ret = wasm.boolean_op_paths(ptr0, len0, ptr1, len1);
        var ptr3 = ret[0];
        var len3 = ret[1];
        if (ret[3]) {
            ptr3 = 0; len3 = 0;
            throw takeFromExternrefTable0(ret[2]);
        }
        deferred4_0 = ptr3;
        deferred4_1 = len3;
        return getStringFromWasm0(ptr3, len3);
    } finally {
        wasm.__wbindgen_free(deferred4_0, deferred4_1, 1);
    }
}

/**
 * Clear the cached font from memory
 */
export function clear_font_cache() {
    wasm.clear_font_cache();
}

/**
 * Drop transient live kerning preview overrides.
 */
export function clear_preview_kerning_overlay() {
    wasm.clear_preview_kerning_overlay();
}

/**
 * Drop all transient live-drag preview overlay state.
 */
export function clear_preview_layer_overlay() {
    wasm.clear_preview_layer_overlay();
}

/**
 * Compute layout closure from AFDKO feature text and glyph names without a
 * cached full font. Used for sparse cloud hydration before glyph shards load.
 * @param {string} feature_code
 * @param {string} glyph_names_json
 * @param {string} seed_names_json
 * @returns {string}
 */
export function close_layout_from_fea(feature_code, glyph_names_json, seed_names_json) {
    let deferred5_0;
    let deferred5_1;
    try {
        const ptr0 = passStringToWasm0(feature_code, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        const ptr1 = passStringToWasm0(glyph_names_json, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len1 = WASM_VECTOR_LEN;
        const ptr2 = passStringToWasm0(seed_names_json, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len2 = WASM_VECTOR_LEN;
        const ret = wasm.close_layout_from_fea(ptr0, len0, ptr1, len1, ptr2, len2);
        var ptr4 = ret[0];
        var len4 = ret[1];
        if (ret[3]) {
            ptr4 = 0; len4 = 0;
            throw takeFromExternrefTable0(ret[2]);
        }
        deferred5_0 = ptr4;
        deferred5_1 = len4;
        return getStringFromWasm0(ptr4, len4);
    } finally {
        wasm.__wbindgen_free(deferred5_0, deferred5_1, 1);
    }
}

/**
 * @param {string} babelfont_json
 * @param {any} options
 * @returns {Uint8Array}
 */
export function compile_babelfont(babelfont_json, options) {
    const ptr0 = passStringToWasm0(babelfont_json, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
    const len0 = WASM_VECTOR_LEN;
    const ret = wasm.compile_babelfont(ptr0, len0, options);
    if (ret[3]) {
        throw takeFromExternrefTable0(ret[2]);
    }
    var v2 = getArrayU8FromWasm0(ret[0], ret[1]).slice();
    wasm.__wbindgen_free(ret[0], ret[1] * 1, 1);
    return v2;
}

/**
 * Compile the cached font to TTF
 *
 * This is a convenience function that compiles the currently cached font
 * without needing to pass the JSON again.
 *
 * # Arguments
 * * `options` - Compilation options (same as compile_babelfont)
 *
 * # Returns
 * * `Vec<u8>` - Compiled TTF font bytes
 * @param {any} options
 * @returns {Uint8Array}
 */
export function compile_cached_font(options) {
    const ret = wasm.compile_cached_font(options);
    if (ret[3]) {
        throw takeFromExternrefTable0(ret[2]);
    }
    var v1 = getArrayU8FromWasm0(ret[0], ret[1]).slice();
    wasm.__wbindgen_free(ret[0], ret[1] * 1, 1);
    return v1;
}

/**
 * Compile cached font using the last primed layout closure subset.
 * @param {any} options
 * @returns {Uint8Array}
 */
export function compile_cached_font_from_last_layout_closure(options) {
    const ret = wasm.compile_cached_font_from_last_layout_closure(options);
    if (ret[3]) {
        throw takeFromExternrefTable0(ret[2]);
    }
    var v1 = getArrayU8FromWasm0(ret[0], ret[1]).slice();
    wasm.__wbindgen_free(ret[0], ret[1] * 1, 1);
    return v1;
}

/**
 * Compile the current cached font, store its bytes in the debug cache, and
 * return only the stable hash used to retrieve those bytes later.
 * @param {any} options
 * @returns {string}
 */
export function compile_cached_font_to_debug_hash(options) {
    let deferred2_0;
    let deferred2_1;
    try {
        const ret = wasm.compile_cached_font_to_debug_hash(options);
        var ptr1 = ret[0];
        var len1 = ret[1];
        if (ret[3]) {
            ptr1 = 0; len1 = 0;
            throw takeFromExternrefTable0(ret[2]);
        }
        deferred2_0 = ptr1;
        deferred2_1 = len1;
        return getStringFromWasm0(ptr1, len1);
    } finally {
        wasm.__wbindgen_free(deferred2_0, deferred2_1, 1);
    }
}

/**
 * Compile the committed-state debug cached font using the last primed debug
 * layout closure subset. Returns a stable hash key for retrieving the cached
 * font bytes via get_debug_cached_font_bytes().
 * @param {any} options
 * @returns {string}
 */
export function compile_debug_cached_font_from_last_layout_closure(options) {
    let deferred2_0;
    let deferred2_1;
    try {
        const ret = wasm.compile_debug_cached_font_from_last_layout_closure(options);
        var ptr1 = ret[0];
        var len1 = ret[1];
        if (ret[3]) {
            ptr1 = 0; len1 = 0;
            throw takeFromExternrefTable0(ret[2]);
        }
        deferred2_0 = ptr1;
        deferred2_1 = len1;
        return getStringFromWasm0(ptr1, len1);
    } finally {
        wasm.__wbindgen_free(deferred2_0, deferred2_1, 1);
    }
}

/**
 * preview layout closure subset.
 * @param {any} options
 * @returns {Uint8Array}
 */
export function compile_preview_cached_font_from_last_layout_closure(options) {
    const ret = wasm.compile_preview_cached_font_from_last_layout_closure(options);
    if (ret[3]) {
        throw takeFromExternrefTable0(ret[2]);
    }
    var v1 = getArrayU8FromWasm0(ret[0], ret[1]).slice();
    wasm.__wbindgen_free(ret[0], ret[1] * 1, 1);
    return v1;
}

/**
 * @param {string} code
 * @returns {string}
 */
export function core_analyze_opentype_code(code) {
    let deferred3_0;
    let deferred3_1;
    try {
        const ptr0 = passStringToWasm0(code, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.core_analyze_opentype_code(ptr0, len0);
        var ptr2 = ret[0];
        var len2 = ret[1];
        if (ret[3]) {
            ptr2 = 0; len2 = 0;
            throw takeFromExternrefTable0(ret[2]);
        }
        deferred3_0 = ptr2;
        deferred3_1 = len2;
        return getStringFromWasm0(ptr2, len2);
    } finally {
        wasm.__wbindgen_free(deferred3_0, deferred3_1, 1);
    }
}

/**
 * @param {string} code
 * @param {string} deleted_json
 * @returns {string}
 */
export function core_collect_feature_lines_referencing_deleted_glyphs(code, deleted_json) {
    let deferred4_0;
    let deferred4_1;
    try {
        const ptr0 = passStringToWasm0(code, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        const ptr1 = passStringToWasm0(deleted_json, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len1 = WASM_VECTOR_LEN;
        const ret = wasm.core_collect_feature_lines_referencing_deleted_glyphs(ptr0, len0, ptr1, len1);
        var ptr3 = ret[0];
        var len3 = ret[1];
        if (ret[3]) {
            ptr3 = 0; len3 = 0;
            throw takeFromExternrefTable0(ret[2]);
        }
        deferred4_0 = ptr3;
        deferred4_1 = len3;
        return getStringFromWasm0(ptr3, len3);
    } finally {
        wasm.__wbindgen_free(deferred4_0, deferred4_1, 1);
    }
}

/**
 * @param {string} code
 * @param {string} deleted_json
 * @returns {string}
 */
export function core_comment_out_feature_lines_referencing_deleted_glyphs(code, deleted_json) {
    let deferred4_0;
    let deferred4_1;
    try {
        const ptr0 = passStringToWasm0(code, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        const ptr1 = passStringToWasm0(deleted_json, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len1 = WASM_VECTOR_LEN;
        const ret = wasm.core_comment_out_feature_lines_referencing_deleted_glyphs(ptr0, len0, ptr1, len1);
        var ptr3 = ret[0];
        var len3 = ret[1];
        if (ret[3]) {
            ptr3 = 0; len3 = 0;
            throw takeFromExternrefTable0(ret[2]);
        }
        deferred4_0 = ptr3;
        deferred4_1 = len3;
        return getStringFromWasm0(ptr3, len3);
    } finally {
        wasm.__wbindgen_free(deferred4_0, deferred4_1, 1);
    }
}

/**
 * @param {string} drawing_json
 * @returns {string | undefined}
 */
export function core_compute_drawing_fingerprint(drawing_json) {
    const ptr0 = passStringToWasm0(drawing_json, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
    const len0 = WASM_VECTOR_LEN;
    const ret = wasm.core_compute_drawing_fingerprint(ptr0, len0);
    if (ret[3]) {
        throw takeFromExternrefTable0(ret[2]);
    }
    let v2;
    if (ret[0] !== 0) {
        v2 = getStringFromWasm0(ret[0], ret[1]).slice();
        wasm.__wbindgen_free(ret[0], ret[1] * 1, 1);
    }
    return v2;
}

/**
 * @param {string} code
 * @param {string} deleted_json
 * @returns {number}
 */
export function core_count_deleted_glyph_tokens_in_feature_code(code, deleted_json) {
    const ptr0 = passStringToWasm0(code, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
    const len0 = WASM_VECTOR_LEN;
    const ptr1 = passStringToWasm0(deleted_json, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
    const len1 = WASM_VECTOR_LEN;
    const ret = wasm.core_count_deleted_glyph_tokens_in_feature_code(ptr0, len0, ptr1, len1);
    if (ret[2]) {
        throw takeFromExternrefTable0(ret[1]);
    }
    return ret[0] >>> 0;
}

/**
 * @param {string} axes_json
 * @param {string} design_loc_json
 * @returns {string}
 */
export function core_extend_axes_for_designspace_location(axes_json, design_loc_json) {
    let deferred4_0;
    let deferred4_1;
    try {
        const ptr0 = passStringToWasm0(axes_json, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        const ptr1 = passStringToWasm0(design_loc_json, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len1 = WASM_VECTOR_LEN;
        const ret = wasm.core_extend_axes_for_designspace_location(ptr0, len0, ptr1, len1);
        var ptr3 = ret[0];
        var len3 = ret[1];
        if (ret[3]) {
            ptr3 = 0; len3 = 0;
            throw takeFromExternrefTable0(ret[2]);
        }
        deferred4_0 = ptr3;
        deferred4_1 = len3;
        return getStringFromWasm0(ptr3, len3);
    } finally {
        wasm.__wbindgen_free(deferred4_0, deferred4_1, 1);
    }
}

/**
 * @param {string} code
 * @param {string} deleted_json
 * @returns {boolean}
 */
export function core_feature_code_references_deleted_glyph(code, deleted_json) {
    const ptr0 = passStringToWasm0(code, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
    const len0 = WASM_VECTOR_LEN;
    const ptr1 = passStringToWasm0(deleted_json, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
    const len1 = WASM_VECTOR_LEN;
    const ret = wasm.core_feature_code_references_deleted_glyph(ptr0, len0, ptr1, len1);
    if (ret[2]) {
        throw takeFromExternrefTable0(ret[1]);
    }
    return ret[0] !== 0;
}

/**
 * @param {string} paths_json
 * @param {number} x1
 * @param {number} y1
 * @param {number} x2
 * @param {number} y2
 * @returns {string}
 */
export function core_intersect_paths_with_line(paths_json, x1, y1, x2, y2) {
    let deferred3_0;
    let deferred3_1;
    try {
        const ptr0 = passStringToWasm0(paths_json, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.core_intersect_paths_with_line(ptr0, len0, x1, y1, x2, y2);
        var ptr2 = ret[0];
        var len2 = ret[1];
        if (ret[3]) {
            ptr2 = 0; len2 = 0;
            throw takeFromExternrefTable0(ret[2]);
        }
        deferred3_0 = ptr2;
        deferred3_1 = len2;
        return getStringFromWasm0(ptr2, len2);
    } finally {
        wasm.__wbindgen_free(deferred3_0, deferred3_1, 1);
    }
}

/**
 * @param {string} a_json
 * @param {string} b_json
 * @param {number} tolerance
 * @returns {string}
 */
export function core_join_cubics(a_json, b_json, tolerance) {
    let deferred4_0;
    let deferred4_1;
    try {
        const ptr0 = passStringToWasm0(a_json, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        const ptr1 = passStringToWasm0(b_json, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len1 = WASM_VECTOR_LEN;
        const ret = wasm.core_join_cubics(ptr0, len0, ptr1, len1, tolerance);
        var ptr3 = ret[0];
        var len3 = ret[1];
        if (ret[3]) {
            ptr3 = 0; len3 = 0;
            throw takeFromExternrefTable0(ret[2]);
        }
        deferred4_0 = ptr3;
        deferred4_1 = len3;
        return getStringFromWasm0(ptr3, len3);
    } finally {
        wasm.__wbindgen_free(deferred4_0, deferred4_1, 1);
    }
}

/**
 * Parse a Glyphs/Counterpunch metrics key using `counterpunch_core::metrics::parse_metrics_key_with_glyphs`.
 * @param {string} raw_key
 * @param {string} glyph_names_json
 * @returns {string}
 */
export function core_parse_metrics_key(raw_key, glyph_names_json) {
    let deferred4_0;
    let deferred4_1;
    try {
        const ptr0 = passStringToWasm0(raw_key, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        const ptr1 = passStringToWasm0(glyph_names_json, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len1 = WASM_VECTOR_LEN;
        const ret = wasm.core_parse_metrics_key(ptr0, len0, ptr1, len1);
        var ptr3 = ret[0];
        var len3 = ret[1];
        if (ret[3]) {
            ptr3 = 0; len3 = 0;
            throw takeFromExternrefTable0(ret[2]);
        }
        deferred4_0 = ptr3;
        deferred4_1 = len3;
        return getStringFromWasm0(ptr3, len3);
    } finally {
        wasm.__wbindgen_free(deferred4_0, deferred4_1, 1);
    }
}

/**
 * @param {string} paths_json
 * @returns {string}
 */
export function core_paths_bounds(paths_json) {
    let deferred3_0;
    let deferred3_1;
    try {
        const ptr0 = passStringToWasm0(paths_json, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.core_paths_bounds(ptr0, len0);
        var ptr2 = ret[0];
        var len2 = ret[1];
        if (ret[3]) {
            ptr2 = 0; len2 = 0;
            throw takeFromExternrefTable0(ret[2]);
        }
        deferred3_0 = ptr2;
        deferred3_1 = len2;
        return getStringFromWasm0(ptr2, len2);
    } finally {
        wasm.__wbindgen_free(deferred3_0, deferred3_1, 1);
    }
}

/**
 * @param {string} code
 * @param {string} deleted_json
 * @returns {string}
 */
export function core_strip_deleted_glyph_tokens_from_class_code(code, deleted_json) {
    let deferred4_0;
    let deferred4_1;
    try {
        const ptr0 = passStringToWasm0(code, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        const ptr1 = passStringToWasm0(deleted_json, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len1 = WASM_VECTOR_LEN;
        const ret = wasm.core_strip_deleted_glyph_tokens_from_class_code(ptr0, len0, ptr1, len1);
        var ptr3 = ret[0];
        var len3 = ret[1];
        if (ret[3]) {
            ptr3 = 0; len3 = 0;
            throw takeFromExternrefTable0(ret[2]);
        }
        deferred4_0 = ptr3;
        deferred4_1 = len3;
        return getStringFromWasm0(ptr3, len3);
    } finally {
        wasm.__wbindgen_free(deferred4_0, deferred4_1, 1);
    }
}

/**
 * @param {string} svg_d
 * @returns {string}
 */
export function core_svg_path_bounds(svg_d) {
    let deferred3_0;
    let deferred3_1;
    try {
        const ptr0 = passStringToWasm0(svg_d, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.core_svg_path_bounds(ptr0, len0);
        var ptr2 = ret[0];
        var len2 = ret[1];
        if (ret[3]) {
            ptr2 = 0; len2 = 0;
            throw takeFromExternrefTable0(ret[2]);
        }
        deferred3_0 = ptr2;
        deferred3_1 = len2;
        return getStringFromWasm0(ptr2, len2);
    } finally {
        wasm.__wbindgen_free(deferred3_0, deferred3_1, 1);
    }
}

/**
 * [`ufo_glyph_files_for_paths`] for a designspace project: the glyphs that
 * changed `.glif` files belong to, with each glyph's files in every UFO.
 * @param {string} document
 * @param {string} layout_entries_json
 * @param {string} paths_json
 * @returns {string}
 */
export function designspace_glyph_files_for_paths(document, layout_entries_json, paths_json) {
    let deferred5_0;
    let deferred5_1;
    try {
        const ptr0 = passStringToWasm0(document, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        const ptr1 = passStringToWasm0(layout_entries_json, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len1 = WASM_VECTOR_LEN;
        const ptr2 = passStringToWasm0(paths_json, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len2 = WASM_VECTOR_LEN;
        const ret = wasm.designspace_glyph_files_for_paths(ptr0, len0, ptr1, len1, ptr2, len2);
        var ptr4 = ret[0];
        var len4 = ret[1];
        if (ret[3]) {
            ptr4 = 0; len4 = 0;
            throw takeFromExternrefTable0(ret[2]);
        }
        deferred5_0 = ptr4;
        deferred5_1 = len4;
        return getStringFromWasm0(ptr4, len4);
    } finally {
        wasm.__wbindgen_free(deferred5_0, deferred5_1, 1);
    }
}

/**
 * The UFOs a designspace document's sources live in, as a JSON array of
 * paths relative to the document.
 * @param {string} document
 * @returns {string}
 */
export function designspace_source_files(document) {
    let deferred3_0;
    let deferred3_1;
    try {
        const ptr0 = passStringToWasm0(document, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.designspace_source_files(ptr0, len0);
        var ptr2 = ret[0];
        var len2 = ret[1];
        if (ret[3]) {
            ptr2 = 0; len2 = 0;
            throw takeFromExternrefTable0(ret[2]);
        }
        deferred3_0 = ptr2;
        deferred3_1 = len2;
        return getStringFromWasm0(ptr2, len2);
    } finally {
        wasm.__wbindgen_free(deferred3_0, deferred3_1, 1);
    }
}

/**
 * @param {number} handle
 * @param {number} glyph_idx
 * @param {number} layer_idx
 * @param {number} anchor_idx
 * @returns {number}
 */
export function doc_anchor_get_x(handle, glyph_idx, layer_idx, anchor_idx) {
    const ret = wasm.doc_anchor_get_x(handle, glyph_idx, layer_idx, anchor_idx);
    return ret;
}

/**
 * @param {number} handle
 * @param {number} glyph_idx
 * @param {number} layer_idx
 * @param {number} anchor_idx
 * @returns {number}
 */
export function doc_anchor_get_y(handle, glyph_idx, layer_idx, anchor_idx) {
    const ret = wasm.doc_anchor_get_y(handle, glyph_idx, layer_idx, anchor_idx);
    return ret;
}

/**
 * @param {number} handle
 * @param {number} glyph_idx
 * @param {number} layer_idx
 * @param {number} anchor_idx
 * @param {number} x
 * @param {number} y
 * @returns {boolean}
 */
export function doc_anchor_set_xy(handle, glyph_idx, layer_idx, anchor_idx, x, y) {
    const ret = wasm.doc_anchor_set_xy(handle, glyph_idx, layer_idx, anchor_idx, x, y);
    return ret !== 0;
}

/**
 * @param {number} handle
 * @param {string} path_json
 * @returns {number}
 */
export function doc_array_len(handle, path_json) {
    const ptr0 = passStringToWasm0(path_json, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
    const len0 = WASM_VECTOR_LEN;
    const ret = wasm.doc_array_len(handle, ptr0, len0);
    if (ret[2]) {
        throw takeFromExternrefTable0(ret[1]);
    }
    return ret[0];
}

/**
 * @param {number} handle
 * @param {string} path_json
 * @param {string} value_json
 * @returns {number}
 */
export function doc_array_push_json(handle, path_json, value_json) {
    const ptr0 = passStringToWasm0(path_json, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
    const len0 = WASM_VECTOR_LEN;
    const ptr1 = passStringToWasm0(value_json, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
    const len1 = WASM_VECTOR_LEN;
    const ret = wasm.doc_array_push_json(handle, ptr0, len0, ptr1, len1);
    if (ret[2]) {
        throw takeFromExternrefTable0(ret[1]);
    }
    return ret[0];
}

/**
 * @param {number} handle
 * @param {string} path_json
 * @param {number} start
 * @param {number} delete_count
 * @param {string} items_json
 * @returns {string}
 */
export function doc_array_splice_json(handle, path_json, start, delete_count, items_json) {
    let deferred4_0;
    let deferred4_1;
    try {
        const ptr0 = passStringToWasm0(path_json, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        const ptr1 = passStringToWasm0(items_json, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len1 = WASM_VECTOR_LEN;
        const ret = wasm.doc_array_splice_json(handle, ptr0, len0, start, delete_count, ptr1, len1);
        var ptr3 = ret[0];
        var len3 = ret[1];
        if (ret[3]) {
            ptr3 = 0; len3 = 0;
            throw takeFromExternrefTable0(ret[2]);
        }
        deferred4_0 = ptr3;
        deferred4_1 = len3;
        return getStringFromWasm0(ptr3, len3);
    } finally {
        wasm.__wbindgen_free(deferred4_0, deferred4_1, 1);
    }
}

/**
 * Calculate outline interpolation compatibility across a glyph's drawings in Rust.
 * @param {number} handle
 * @param {string} glyph_name
 * @returns {string}
 */
export function doc_calculate_outline_compatibility(handle, glyph_name) {
    let deferred3_0;
    let deferred3_1;
    try {
        const ptr0 = passStringToWasm0(glyph_name, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.doc_calculate_outline_compatibility(handle, ptr0, len0);
        var ptr2 = ret[0];
        var len2 = ret[1];
        if (ret[3]) {
            ptr2 = 0; len2 = 0;
            throw takeFromExternrefTable0(ret[2]);
        }
        deferred3_0 = ptr2;
        deferred3_1 = len2;
        return getStringFromWasm0(ptr2, len2);
    } finally {
        wasm.__wbindgen_free(deferred3_0, deferred3_1, 1);
    }
}

/**
 * @param {number} handle
 * @returns {boolean}
 */
export function doc_close(handle) {
    const ret = wasm.doc_close(handle);
    return ret !== 0;
}

/**
 * Collect all glyph names transitively referencing any glyph in `seed_glyphs_json`.
 * @param {number} handle
 * @param {string} seed_glyphs_json
 * @returns {string}
 */
export function doc_collect_component_dependents(handle, seed_glyphs_json) {
    let deferred3_0;
    let deferred3_1;
    try {
        const ptr0 = passStringToWasm0(seed_glyphs_json, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.doc_collect_component_dependents(handle, ptr0, len0);
        var ptr2 = ret[0];
        var len2 = ret[1];
        if (ret[3]) {
            ptr2 = 0; len2 = 0;
            throw takeFromExternrefTable0(ret[2]);
        }
        deferred3_0 = ptr2;
        deferred3_1 = len2;
        return getStringFromWasm0(ptr2, len2);
    } finally {
        wasm.__wbindgen_free(deferred3_0, deferred3_1, 1);
    }
}

/**
 * @param {number} handle
 * @param {string} options_json
 * @returns {Uint8Array}
 */
export function doc_compile(handle, options_json) {
    const ptr0 = passStringToWasm0(options_json, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
    const len0 = WASM_VECTOR_LEN;
    const ret = wasm.doc_compile(handle, ptr0, len0);
    if (ret[3]) {
        throw takeFromExternrefTable0(ret[2]);
    }
    var v2 = getArrayU8FromWasm0(ret[0], ret[1]).slice();
    wasm.__wbindgen_free(ret[0], ret[1] * 1, 1);
    return v2;
}

/**
 * @param {number} handle
 * @param {number} glyph_idx
 * @param {number} layer_idx
 * @param {number} shape_idx
 * @param {number} tx
 * @param {number} ty
 * @returns {boolean}
 */
export function doc_component_set_translation(handle, glyph_idx, layer_idx, shape_idx, tx, ty) {
    const ret = wasm.doc_component_set_translation(handle, glyph_idx, layer_idx, shape_idx, tx, ty);
    return ret !== 0;
}

/**
 * Convert matching manual components to automatic in Rust.
 * @param {number} handle
 * @param {number} publish_mode
 * @returns {string}
 */
export function doc_convert_matching_manual_components(handle, publish_mode) {
    let deferred2_0;
    let deferred2_1;
    try {
        const ret = wasm.doc_convert_matching_manual_components(handle, publish_mode);
        var ptr1 = ret[0];
        var len1 = ret[1];
        if (ret[3]) {
            ptr1 = 0; len1 = 0;
            throw takeFromExternrefTable0(ret[2]);
        }
        deferred2_0 = ptr1;
        deferred2_1 = len1;
        return getStringFromWasm0(ptr1, len1);
    } finally {
        wasm.__wbindgen_free(deferred2_0, deferred2_1, 1);
    }
}

/**
 * @param {number} handle
 * @returns {number}
 */
export function doc_copy(handle) {
    const ret = wasm.doc_copy(handle);
    if (ret[2]) {
        throw takeFromExternrefTable0(ret[1]);
    }
    return ret[0] >>> 0;
}

/**
 * @param {number} handle
 * @param {string} path_json
 * @returns {boolean}
 */
export function doc_delete_path(handle, path_json) {
    const ptr0 = passStringToWasm0(path_json, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
    const len0 = WASM_VECTOR_LEN;
    const ret = wasm.doc_delete_path(handle, ptr0, len0);
    if (ret[2]) {
        throw takeFromExternrefTable0(ret[1]);
    }
    return ret[0] !== 0;
}

/**
 * @param {number} handle
 * @param {number} glyph_idx
 * @param {number} layer_idx
 * @param {boolean} include_anchors
 * @returns {Float64Array}
 */
export function doc_drawing_bounds(handle, glyph_idx, layer_idx, include_anchors) {
    const ret = wasm.doc_drawing_bounds(handle, glyph_idx, layer_idx, include_anchors);
    var v1 = getArrayF64FromWasm0(ret[0], ret[1]).slice();
    wasm.__wbindgen_free(ret[0], ret[1] * 8, 8);
    return v1;
}

/**
 * @param {number} handle
 * @param {number} glyph_idx
 * @param {number} layer_idx
 * @returns {number}
 */
export function doc_drawing_get_width(handle, glyph_idx, layer_idx) {
    const ret = wasm.doc_drawing_get_width(handle, glyph_idx, layer_idx);
    return ret;
}

/**
 * Compute drawing horizontal slice bounds `[min_x, max_x]` at `y` directly in Rust.
 * @param {number} handle
 * @param {number} glyph_idx
 * @param {number} layer_idx
 * @param {number} y
 * @returns {string}
 */
export function doc_drawing_horizontal_slice_bounds(handle, glyph_idx, layer_idx, y) {
    let deferred2_0;
    let deferred2_1;
    try {
        const ret = wasm.doc_drawing_horizontal_slice_bounds(handle, glyph_idx, layer_idx, y);
        var ptr1 = ret[0];
        var len1 = ret[1];
        if (ret[3]) {
            ptr1 = 0; len1 = 0;
            throw takeFromExternrefTable0(ret[2]);
        }
        deferred2_0 = ptr1;
        deferred2_1 = len1;
        return getStringFromWasm0(ptr1, len1);
    } finally {
        wasm.__wbindgen_free(deferred2_0, deferred2_1, 1);
    }
}

/**
 * Compute drawing LSB directly in Rust (`counterpunch_core::metrics::drawing_lsb`).
 * @param {number} handle
 * @param {number} glyph_idx
 * @param {number} layer_idx
 * @returns {number}
 */
export function doc_drawing_lsb(handle, glyph_idx, layer_idx) {
    const ret = wasm.doc_drawing_lsb(handle, glyph_idx, layer_idx);
    return ret;
}

/**
 * @param {number} handle
 * @param {number} glyph_idx
 * @param {number} layer_idx
 * @returns {Int32Array}
 */
export function doc_drawing_path_indices(handle, glyph_idx, layer_idx) {
    const ret = wasm.doc_drawing_path_indices(handle, glyph_idx, layer_idx);
    var v1 = getArrayI32FromWasm0(ret[0], ret[1]).slice();
    wasm.__wbindgen_free(ret[0], ret[1] * 4, 4);
    return v1;
}

/**
 * Compute drawing RSB directly in Rust (`counterpunch_core::metrics::drawing_rsb`).
 * @param {number} handle
 * @param {number} glyph_idx
 * @param {number} layer_idx
 * @returns {number}
 */
export function doc_drawing_rsb(handle, glyph_idx, layer_idx) {
    const ret = wasm.doc_drawing_rsb(handle, glyph_idx, layer_idx);
    return ret;
}

/**
 * @param {number} handle
 * @param {number} glyph_idx
 * @param {number} layer_idx
 * @param {number} width
 * @returns {boolean}
 */
export function doc_drawing_set_width(handle, glyph_idx, layer_idx, width) {
    const ret = wasm.doc_drawing_set_width(handle, glyph_idx, layer_idx, width);
    return ret !== 0;
}

/**
 * Return ordered candidate target anchor names for component `comp_idx` in an
 * automatic-aligned drawing, computed in canonical Rust.
 * @param {number} handle
 * @param {number} glyph_idx
 * @param {number} layer_idx
 * @param {number} comp_idx
 * @returns {string}
 */
export function doc_get_automatic_component_target_anchor_options(handle, glyph_idx, layer_idx, comp_idx) {
    let deferred2_0;
    let deferred2_1;
    try {
        const ret = wasm.doc_get_automatic_component_target_anchor_options(handle, glyph_idx, layer_idx, comp_idx);
        var ptr1 = ret[0];
        var len1 = ret[1];
        if (ret[3]) {
            ptr1 = 0; len1 = 0;
            throw takeFromExternrefTable0(ret[2]);
        }
        deferred2_0 = ptr1;
        deferred2_1 = len1;
        return getStringFromWasm0(ptr1, len1);
    } finally {
        wasm.__wbindgen_free(deferred2_0, deferred2_1, 1);
    }
}

/**
 * Compute canonical automatic composition layout for a single drawing in Rust.
 * @param {number} handle
 * @param {number} glyph_idx
 * @param {number} layer_idx
 * @param {boolean} allow_manual
 * @returns {string}
 */
export function doc_get_automatic_composition_layout(handle, glyph_idx, layer_idx, allow_manual) {
    let deferred2_0;
    let deferred2_1;
    try {
        const ret = wasm.doc_get_automatic_composition_layout(handle, glyph_idx, layer_idx, allow_manual);
        var ptr1 = ret[0];
        var len1 = ret[1];
        if (ret[3]) {
            ptr1 = 0; len1 = 0;
            throw takeFromExternrefTable0(ret[2]);
        }
        deferred2_0 = ptr1;
        deferred2_1 = len1;
        return getStringFromWasm0(ptr1, len1);
    } finally {
        wasm.__wbindgen_free(deferred2_0, deferred2_1, 1);
    }
}

/**
 * @param {number} handle
 * @param {string} path_json
 * @returns {number}
 */
export function doc_get_f64(handle, path_json) {
    const ptr0 = passStringToWasm0(path_json, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
    const len0 = WASM_VECTOR_LEN;
    const ret = wasm.doc_get_f64(handle, ptr0, len0);
    if (ret[2]) {
        throw takeFromExternrefTable0(ret[1]);
    }
    return ret[0];
}

/**
 * @param {number} handle
 * @param {string} path_json
 * @returns {string}
 */
export function doc_get_path_json(handle, path_json) {
    let deferred3_0;
    let deferred3_1;
    try {
        const ptr0 = passStringToWasm0(path_json, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.doc_get_path_json(handle, ptr0, len0);
        var ptr2 = ret[0];
        var len2 = ret[1];
        if (ret[3]) {
            ptr2 = 0; len2 = 0;
            throw takeFromExternrefTable0(ret[2]);
        }
        deferred3_0 = ptr2;
        deferred3_1 = len2;
        return getStringFromWasm0(ptr2, len2);
    } finally {
        wasm.__wbindgen_free(deferred3_0, deferred3_1, 1);
    }
}

/**
 * @param {number} handle
 * @param {string} path_json
 * @returns {any}
 */
export function doc_get_str(handle, path_json) {
    const ptr0 = passStringToWasm0(path_json, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
    const len0 = WASM_VECTOR_LEN;
    const ret = wasm.doc_get_str(handle, ptr0, len0);
    if (ret[2]) {
        throw takeFromExternrefTable0(ret[1]);
    }
    return takeFromExternrefTable0(ret[0]);
}

/**
 * @param {number} handle
 * @returns {number}
 */
export function doc_glyph_count(handle) {
    const ret = wasm.doc_glyph_count(handle);
    return ret >>> 0;
}

/**
 * @param {number} handle
 * @param {number} glyph_idx
 * @returns {Int32Array}
 */
export function doc_glyph_drawing_indices(handle, glyph_idx) {
    const ret = wasm.doc_glyph_drawing_indices(handle, glyph_idx);
    var v1 = getArrayI32FromWasm0(ret[0], ret[1]).slice();
    wasm.__wbindgen_free(ret[0], ret[1] * 4, 4);
    return v1;
}

/**
 * @param {number} handle
 * @param {string} name
 * @returns {number}
 */
export function doc_glyph_index_by_name(handle, name) {
    const ptr0 = passStringToWasm0(name, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
    const len0 = WASM_VECTOR_LEN;
    const ret = wasm.doc_glyph_index_by_name(handle, ptr0, len0);
    return ret;
}

/**
 * @param {number} handle
 * @returns {string}
 */
export function doc_glyph_names_json(handle) {
    let deferred2_0;
    let deferred2_1;
    try {
        const ret = wasm.doc_glyph_names_json(handle);
        var ptr1 = ret[0];
        var len1 = ret[1];
        if (ret[3]) {
            ptr1 = 0; len1 = 0;
            throw takeFromExternrefTable0(ret[2]);
        }
        deferred2_0 = ptr1;
        deferred2_1 = len1;
        return getStringFromWasm0(ptr1, len1);
    } finally {
        wasm.__wbindgen_free(deferred2_0, deferred2_1, 1);
    }
}

/**
 * @param {number} handle
 * @param {string} path_json
 * @returns {boolean}
 */
export function doc_has_path(handle, path_json) {
    const ptr0 = passStringToWasm0(path_json, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
    const len0 = WASM_VECTOR_LEN;
    const ret = wasm.doc_has_path(handle, ptr0, len0);
    if (ret[2]) {
        throw takeFromExternrefTable0(ret[1]);
    }
    return ret[0] !== 0;
}

/**
 * Runtime memory diagnostic proving 1-copy unification: reports glyph counts,
 * exact `Arc::ptr_eq` pointer overlap between `DOC_STORE` and `SHARED_ACTIVE_FONT`,
 * and whether worker `FONT_CACHE` / `Y_DOC` / `DORMANT_GLYPH_STATES` are empty.
 * @param {number} handle
 * @returns {string}
 */
export function doc_memory_diagnostics(handle) {
    let deferred2_0;
    let deferred2_1;
    try {
        const ret = wasm.doc_memory_diagnostics(handle);
        var ptr1 = ret[0];
        var len1 = ret[1];
        if (ret[3]) {
            ptr1 = 0; len1 = 0;
            throw takeFromExternrefTable0(ret[2]);
        }
        deferred2_0 = ptr1;
        deferred2_1 = len1;
        return getStringFromWasm0(ptr1, len1);
    } finally {
        wasm.__wbindgen_free(deferred2_0, deferred2_1, 1);
    }
}

/**
 * Coarse-grained single-call cascading edit: move anchor `(x, y)` + recompose
 * all automatic composite & metrics-key dependents in Rust + publish to shared
 * memory (`publish_mode`: 0=none, 1=preview, 2=active). Zero JSON on input!
 * @param {number} handle
 * @param {number} glyph_idx
 * @param {number} layer_idx
 * @param {number} anchor_idx
 * @param {number} x
 * @param {number} y
 * @param {number} publish_mode
 * @returns {string}
 */
export function doc_move_anchor_and_cascade(handle, glyph_idx, layer_idx, anchor_idx, x, y, publish_mode) {
    let deferred2_0;
    let deferred2_1;
    try {
        const ret = wasm.doc_move_anchor_and_cascade(handle, glyph_idx, layer_idx, anchor_idx, x, y, publish_mode);
        var ptr1 = ret[0];
        var len1 = ret[1];
        if (ret[3]) {
            ptr1 = 0; len1 = 0;
            throw takeFromExternrefTable0(ret[2]);
        }
        deferred2_0 = ptr1;
        deferred2_1 = len1;
        return getStringFromWasm0(ptr1, len1);
    } finally {
        wasm.__wbindgen_free(deferred2_0, deferred2_1, 1);
    }
}

/**
 * Coarse-grained single-call cascading edit: move node `(x, y)` + recompose cascade.
 * @param {number} handle
 * @param {number} glyph_idx
 * @param {number} layer_idx
 * @param {number} shape_idx
 * @param {number} node_idx
 * @param {number} x
 * @param {number} y
 * @param {number} publish_mode
 * @returns {string}
 */
export function doc_move_node_and_cascade(handle, glyph_idx, layer_idx, shape_idx, node_idx, x, y, publish_mode) {
    let deferred2_0;
    let deferred2_1;
    try {
        const ret = wasm.doc_move_node_and_cascade(handle, glyph_idx, layer_idx, shape_idx, node_idx, x, y, publish_mode);
        var ptr1 = ret[0];
        var len1 = ret[1];
        if (ret[3]) {
            ptr1 = 0; len1 = 0;
            throw takeFromExternrefTable0(ret[2]);
        }
        deferred2_0 = ptr1;
        deferred2_1 = len1;
        return getStringFromWasm0(ptr1, len1);
    } finally {
        wasm.__wbindgen_free(deferred2_0, deferred2_1, 1);
    }
}

/**
 * @param {number} handle
 * @param {number} glyph_idx
 * @param {number} layer_idx
 * @param {number} shape_idx
 * @returns {number}
 */
export function doc_node_count(handle, glyph_idx, layer_idx, shape_idx) {
    const ret = wasm.doc_node_count(handle, glyph_idx, layer_idx, shape_idx);
    return ret;
}

/**
 * @param {number} handle
 * @param {number} glyph_idx
 * @param {number} layer_idx
 * @param {number} shape_idx
 * @param {number} node_idx
 * @returns {number}
 */
export function doc_node_get_x(handle, glyph_idx, layer_idx, shape_idx, node_idx) {
    const ret = wasm.doc_node_get_x(handle, glyph_idx, layer_idx, shape_idx, node_idx);
    return ret;
}

/**
 * @param {number} handle
 * @param {number} glyph_idx
 * @param {number} layer_idx
 * @param {number} shape_idx
 * @param {number} node_idx
 * @returns {number}
 */
export function doc_node_get_y(handle, glyph_idx, layer_idx, shape_idx, node_idx) {
    const ret = wasm.doc_node_get_y(handle, glyph_idx, layer_idx, shape_idx, node_idx);
    return ret;
}

/**
 * @param {number} handle
 * @param {number} glyph_idx
 * @param {number} layer_idx
 * @param {number} shape_idx
 * @param {number} node_idx
 * @param {number} x
 * @param {number} y
 * @returns {boolean}
 */
export function doc_node_set_xy(handle, glyph_idx, layer_idx, shape_idx, node_idx, x, y) {
    const ret = wasm.doc_node_set_xy(handle, glyph_idx, layer_idx, shape_idx, node_idx, x, y);
    return ret !== 0;
}

/**
 * @param {number} handle
 * @param {string} path_json
 * @returns {string}
 */
export function doc_object_keys_json(handle, path_json) {
    let deferred3_0;
    let deferred3_1;
    try {
        const ptr0 = passStringToWasm0(path_json, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.doc_object_keys_json(handle, ptr0, len0);
        var ptr2 = ret[0];
        var len2 = ret[1];
        if (ret[3]) {
            ptr2 = 0; len2 = 0;
            throw takeFromExternrefTable0(ret[2]);
        }
        deferred3_0 = ptr2;
        deferred3_1 = len2;
        return getStringFromWasm0(ptr2, len2);
    } finally {
        wasm.__wbindgen_free(deferred3_0, deferred3_1, 1);
    }
}

/**
 * @param {string} json
 * @returns {number}
 */
export function doc_open_json(json) {
    const ptr0 = passStringToWasm0(json, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
    const len0 = WASM_VECTOR_LEN;
    const ret = wasm.doc_open_json(ptr0, len0);
    if (ret[2]) {
        throw takeFromExternrefTable0(ret[1]);
    }
    return ret[0] >>> 0;
}

/**
 * Parse a Glyphs/Babelfont metrics key expression using canonical Rust parser.
 * @param {string} raw
 * @returns {string}
 */
export function doc_parse_metrics_key(raw) {
    let deferred3_0;
    let deferred3_1;
    try {
        const ptr0 = passStringToWasm0(raw, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.doc_parse_metrics_key(ptr0, len0);
        var ptr2 = ret[0];
        var len2 = ret[1];
        if (ret[3]) {
            ptr2 = 0; len2 = 0;
            throw takeFromExternrefTable0(ret[2]);
        }
        deferred3_0 = ptr2;
        deferred3_1 = len2;
        return getStringFromWasm0(ptr2, len2);
    } finally {
        wasm.__wbindgen_free(deferred3_0, deferred3_1, 1);
    }
}

/**
 * Collapse curve segment `segment_idx` back to a straight `Line` in place.
 * @param {number} handle
 * @param {number} glyph_idx
 * @param {number} layer_idx
 * @param {number} shape_idx
 * @param {number} segment_idx
 * @returns {boolean}
 */
export function doc_path_collapse_segment(handle, glyph_idx, layer_idx, shape_idx, segment_idx) {
    const ret = wasm.doc_path_collapse_segment(handle, glyph_idx, layer_idx, shape_idx, segment_idx);
    if (ret[2]) {
        throw takeFromExternrefTable0(ret[1]);
    }
    return ret[0] !== 0;
}

/**
 * Convert straight `Line` segment `segment_idx` into a cubic `Curve` in place.
 * @param {number} handle
 * @param {number} glyph_idx
 * @param {number} layer_idx
 * @param {number} shape_idx
 * @param {number} segment_idx
 * @returns {boolean}
 */
export function doc_path_curve_segment(handle, glyph_idx, layer_idx, shape_idx, segment_idx) {
    const ret = wasm.doc_path_curve_segment(handle, glyph_idx, layer_idx, shape_idx, segment_idx);
    if (ret[2]) {
        throw takeFromExternrefTable0(ret[1]);
    }
    return ret[0] !== 0;
}

/**
 * Delete nodes from a path in Rust using canonical `babelfont::Path::delete_keeping_shape`
 * (`join_bez` curve fitting). Returns JSON array of surviving nodes.
 * @param {number} handle
 * @param {number} glyph_idx
 * @param {number} layer_idx
 * @param {number} shape_idx
 * @param {string} node_indices_json
 * @param {number} tolerance
 * @returns {boolean}
 */
export function doc_path_delete_keeping_shape(handle, glyph_idx, layer_idx, shape_idx, node_indices_json, tolerance) {
    const ptr0 = passStringToWasm0(node_indices_json, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
    const len0 = WASM_VECTOR_LEN;
    const ret = wasm.doc_path_delete_keeping_shape(handle, glyph_idx, layer_idx, shape_idx, ptr0, len0, tolerance);
    if (ret[2]) {
        throw takeFromExternrefTable0(ret[1]);
    }
    return ret[0] !== 0;
}

/**
 * Split segment `segment_idx` at parameter `t ∈ (0, 1)` in place inside `RustDoc`.
 * Returns the inserted on-curve node index, or `-1` on failure.
 * @param {number} handle
 * @param {number} glyph_idx
 * @param {number} layer_idx
 * @param {number} shape_idx
 * @param {number} segment_idx
 * @param {number} t
 * @returns {number}
 */
export function doc_path_insert_node(handle, glyph_idx, layer_idx, shape_idx, segment_idx, t) {
    const ret = wasm.doc_path_insert_node(handle, glyph_idx, layer_idx, shape_idx, segment_idx, t);
    if (ret[2]) {
        throw takeFromExternrefTable0(ret[1]);
    }
    return ret[0];
}

/**
 * Reverse a path's contour direction in place inside `RustDoc`.
 * @param {number} handle
 * @param {number} glyph_idx
 * @param {number} layer_idx
 * @param {number} shape_idx
 * @returns {boolean}
 */
export function doc_path_reverse(handle, glyph_idx, layer_idx, shape_idx) {
    const ret = wasm.doc_path_reverse(handle, glyph_idx, layer_idx, shape_idx);
    if (ret[2]) {
        throw takeFromExternrefTable0(ret[1]);
    }
    return ret[0] !== 0;
}

/**
 * Preflight glyph deletions directly in Rust (`counterpunch_core::preflight`).
 * @param {number} handle
 * @param {string} names_json
 * @returns {string}
 */
export function doc_preflight_delete_glyphs(handle, names_json) {
    let deferred3_0;
    let deferred3_1;
    try {
        const ptr0 = passStringToWasm0(names_json, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.doc_preflight_delete_glyphs(handle, ptr0, len0);
        var ptr2 = ret[0];
        var len2 = ret[1];
        if (ret[3]) {
            ptr2 = 0; len2 = 0;
            throw takeFromExternrefTable0(ret[2]);
        }
        deferred3_0 = ptr2;
        deferred3_1 = len2;
        return getStringFromWasm0(ptr2, len2);
    } finally {
        wasm.__wbindgen_free(deferred3_0, deferred3_1, 1);
    }
}

/**
 * Preflight manual-to-automatic component conversion in Rust.
 * @param {number} handle
 * @returns {string}
 */
export function doc_preflight_manual_component_conversion(handle) {
    let deferred2_0;
    let deferred2_1;
    try {
        const ret = wasm.doc_preflight_manual_component_conversion(handle);
        var ptr1 = ret[0];
        var len1 = ret[1];
        if (ret[3]) {
            ptr1 = 0; len1 = 0;
            throw takeFromExternrefTable0(ret[2]);
        }
        deferred2_0 = ptr1;
        deferred2_1 = len1;
        return getStringFromWasm0(ptr1, len1);
    } finally {
        wasm.__wbindgen_free(deferred2_0, deferred2_1, 1);
    }
}

/**
 * Publish `DOC_STORE[handle]`'s current `Arc<babelfont::Glyph>` pointers and
 * cached header `Arc` to `SHARED_ACTIVE_FONT` lock-free (~2 µs on glyph edits).
 * When `merge_into_existing` is true (sparse local open where `SHARED_ACTIVE_FONT`
 * still holds unhydrated glyphs), patches `DOC_STORE`'s glyphs into the existing
 * `SHARED_ACTIVE_FONT` without dropping unhydrated glyphs.
 * @param {number} handle
 * @param {boolean} merge_into_existing
 * @returns {number}
 */
export function doc_publish_shared_active_font(handle, merge_into_existing) {
    const ret = wasm.doc_publish_shared_active_font(handle, merge_into_existing);
    if (ret[2]) {
        throw takeFromExternrefTable0(ret[1]);
    }
    return ret[0];
}

/**
 * O(1) incremental publish for glyph-only edits (`!meta_changed`): clones only
 * the `Vec<Arc<Glyph>>` pointer array (~8 KB) of `SHARED_ACTIVE_FONT` and swaps
 * in the updated `Arc<babelfont::Glyph>` pointers for `changed_glyphs_json`.
 * Falls back to full `doc_publish_shared_active_font` if `SHARED_ACTIVE_FONT`
 * is empty or any changed glyph is missing/untyped.
 * @param {number} handle
 * @param {string} changed_glyphs_json
 * @param {boolean} merge_into_existing
 * @returns {number}
 */
export function doc_publish_shared_active_font_delta(handle, changed_glyphs_json, merge_into_existing) {
    const ptr0 = passStringToWasm0(changed_glyphs_json, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
    const len0 = WASM_VECTOR_LEN;
    const ret = wasm.doc_publish_shared_active_font_delta(handle, ptr0, len0, merge_into_existing);
    if (ret[2]) {
        throw takeFromExternrefTable0(ret[1]);
    }
    return ret[0];
}

/**
 * Publish live-drag preview `Arc<babelfont::Glyph>` pointers into
 * `SHARED_PREVIEW_GLYPHS` in shared WASM memory (zero geometry cloning, zero
 * JSON across `postMessage`). Merges into any existing preview map so
 * subsequent ticks that only touch a subset of targets never wipe out earlier
 * drag targets (e.g. recomposed composites) before the worker consumes them.
 * @param {number} handle
 * @param {string} glyph_names_json
 * @returns {number}
 */
export function doc_publish_shared_preview_glyphs(handle, glyph_names_json) {
    const ptr0 = passStringToWasm0(glyph_names_json, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
    const len0 = WASM_VECTOR_LEN;
    const ret = wasm.doc_publish_shared_preview_glyphs(handle, ptr0, len0);
    if (ret[2]) {
        throw takeFromExternrefTable0(ret[1]);
    }
    return ret[0] >>> 0;
}

/**
 * Run `counterpunch_core::recomposition::recompose_cascade` directly on `RustDoc`
 * using cached reverse dependency maps. Returns JSON array of mutated glyph names.
 * @param {number} handle
 * @param {string} seed_glyphs_json
 * @param {string | null | undefined} station_id
 * @param {number} publish_mode
 * @returns {string}
 */
export function doc_recompose_cascade(handle, seed_glyphs_json, station_id, publish_mode) {
    let deferred4_0;
    let deferred4_1;
    try {
        const ptr0 = passStringToWasm0(seed_glyphs_json, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        var ptr1 = isLikeNone(station_id) ? 0 : passStringToWasm0(station_id, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        var len1 = WASM_VECTOR_LEN;
        const ret = wasm.doc_recompose_cascade(handle, ptr0, len0, ptr1, len1, publish_mode);
        var ptr3 = ret[0];
        var len3 = ret[1];
        if (ret[3]) {
            ptr3 = 0; len3 = 0;
            throw takeFromExternrefTable0(ret[2]);
        }
        deferred4_0 = ptr3;
        deferred4_1 = len3;
        return getStringFromWasm0(ptr3, len3);
    } finally {
        wasm.__wbindgen_free(deferred4_0, deferred4_1, 1);
    }
}

/**
 * Scoped cascading recomposition supporting `allowed_glyphs`, `preserve_glyphs`,
 * `skip_self_glyphs`, and `skip_composites` (so live drags with visible-scope
 * filtering run 100% in Rust).
 * @param {number} handle
 * @param {string} seed_glyphs_json
 * @param {string | null | undefined} station_id
 * @param {string | null | undefined} allowed_glyphs_json
 * @param {string | null | undefined} preserve_glyphs_json
 * @param {string | null | undefined} skip_self_glyphs_json
 * @param {boolean} skip_composites
 * @param {number} publish_mode
 * @returns {string}
 */
export function doc_recompose_cascade_ex(handle, seed_glyphs_json, station_id, allowed_glyphs_json, preserve_glyphs_json, skip_self_glyphs_json, skip_composites, publish_mode) {
    let deferred7_0;
    let deferred7_1;
    try {
        const ptr0 = passStringToWasm0(seed_glyphs_json, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        var ptr1 = isLikeNone(station_id) ? 0 : passStringToWasm0(station_id, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        var len1 = WASM_VECTOR_LEN;
        var ptr2 = isLikeNone(allowed_glyphs_json) ? 0 : passStringToWasm0(allowed_glyphs_json, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        var len2 = WASM_VECTOR_LEN;
        var ptr3 = isLikeNone(preserve_glyphs_json) ? 0 : passStringToWasm0(preserve_glyphs_json, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        var len3 = WASM_VECTOR_LEN;
        var ptr4 = isLikeNone(skip_self_glyphs_json) ? 0 : passStringToWasm0(skip_self_glyphs_json, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        var len4 = WASM_VECTOR_LEN;
        const ret = wasm.doc_recompose_cascade_ex(handle, ptr0, len0, ptr1, len1, ptr2, len2, ptr3, len3, ptr4, len4, skip_composites, publish_mode);
        var ptr6 = ret[0];
        var len6 = ret[1];
        if (ret[3]) {
            ptr6 = 0; len6 = 0;
            throw takeFromExternrefTable0(ret[2]);
        }
        deferred7_0 = ptr6;
        deferred7_1 = len6;
        return getStringFromWasm0(ptr6, len6);
    } finally {
        wasm.__wbindgen_free(deferred7_0, deferred7_1, 1);
    }
}

/**
 * Same as `doc_recompose_cascade_ex`, but also returns compact before/after
 * per-layer diffs (using `FontLayer`'s zero-copy `Arc<SharedUnifiedFont>`
 * before snapshot) so `PatchSyncEngine` can record derived edits without
 * running any TS recomposition or metrics-key loops.
 * @param {number} handle
 * @param {string} seed_glyphs_json
 * @param {string | null | undefined} station_id
 * @param {string | null | undefined} allowed_glyphs_json
 * @param {string | null | undefined} preserve_glyphs_json
 * @param {string | null | undefined} skip_self_glyphs_json
 * @param {boolean} skip_composites
 * @param {number} publish_mode
 * @returns {string}
 */
export function doc_recompose_cascade_with_diff(handle, seed_glyphs_json, station_id, allowed_glyphs_json, preserve_glyphs_json, skip_self_glyphs_json, skip_composites, publish_mode) {
    let deferred7_0;
    let deferred7_1;
    try {
        const ptr0 = passStringToWasm0(seed_glyphs_json, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        var ptr1 = isLikeNone(station_id) ? 0 : passStringToWasm0(station_id, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        var len1 = WASM_VECTOR_LEN;
        var ptr2 = isLikeNone(allowed_glyphs_json) ? 0 : passStringToWasm0(allowed_glyphs_json, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        var len2 = WASM_VECTOR_LEN;
        var ptr3 = isLikeNone(preserve_glyphs_json) ? 0 : passStringToWasm0(preserve_glyphs_json, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        var len3 = WASM_VECTOR_LEN;
        var ptr4 = isLikeNone(skip_self_glyphs_json) ? 0 : passStringToWasm0(skip_self_glyphs_json, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        var len4 = WASM_VECTOR_LEN;
        const ret = wasm.doc_recompose_cascade_with_diff(handle, ptr0, len0, ptr1, len1, ptr2, len2, ptr3, len3, ptr4, len4, skip_composites, publish_mode);
        var ptr6 = ret[0];
        var len6 = ret[1];
        if (ret[3]) {
            ptr6 = 0; len6 = 0;
            throw takeFromExternrefTable0(ret[2]);
        }
        deferred7_0 = ptr6;
        deferred7_1 = len6;
        return getStringFromWasm0(ptr6, len6);
    } finally {
        wasm.__wbindgen_free(deferred7_0, deferred7_1, 1);
    }
}

/**
 * Rebuild automatic composites affected by kerning group membership changes.
 * @param {number} handle
 * @param {string} glyph_names_json
 * @param {number} publish_mode
 * @returns {string}
 */
export function doc_recompose_for_kerning_group_membership(handle, glyph_names_json, publish_mode) {
    let deferred3_0;
    let deferred3_1;
    try {
        const ptr0 = passStringToWasm0(glyph_names_json, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.doc_recompose_for_kerning_group_membership(handle, ptr0, len0, publish_mode);
        var ptr2 = ret[0];
        var len2 = ret[1];
        if (ret[3]) {
            ptr2 = 0; len2 = 0;
            throw takeFromExternrefTable0(ret[2]);
        }
        deferred3_0 = ptr2;
        deferred3_1 = len2;
        return getStringFromWasm0(ptr2, len2);
    } finally {
        wasm.__wbindgen_free(deferred3_0, deferred3_1, 1);
    }
}

/**
 * Same as `doc_recompose_for_kerning_group_membership`, returning compact per-layer diffs
 * so `PatchSyncEngine` can record derived edits when recording is active.
 * @param {number} handle
 * @param {string} glyph_names_json
 * @param {number} publish_mode
 * @returns {string}
 */
export function doc_recompose_for_kerning_group_membership_with_diff(handle, glyph_names_json, publish_mode) {
    let deferred3_0;
    let deferred3_1;
    try {
        const ptr0 = passStringToWasm0(glyph_names_json, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.doc_recompose_for_kerning_group_membership_with_diff(handle, ptr0, len0, publish_mode);
        var ptr2 = ret[0];
        var len2 = ret[1];
        if (ret[3]) {
            ptr2 = 0; len2 = 0;
            throw takeFromExternrefTable0(ret[2]);
        }
        deferred3_0 = ptr2;
        deferred3_1 = len2;
        return getStringFromWasm0(ptr2, len2);
    } finally {
        wasm.__wbindgen_free(deferred3_0, deferred3_1, 1);
    }
}

/**
 * Rebuild automatic composites affected by a kerning pair edit `(first_key, second_key)`.
 * @param {number} handle
 * @param {string} first_key
 * @param {string} second_key
 * @param {string | null | undefined} station_id
 * @param {number} publish_mode
 * @returns {string}
 */
export function doc_recompose_for_kerning_pair(handle, first_key, second_key, station_id, publish_mode) {
    let deferred5_0;
    let deferred5_1;
    try {
        const ptr0 = passStringToWasm0(first_key, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        const ptr1 = passStringToWasm0(second_key, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len1 = WASM_VECTOR_LEN;
        var ptr2 = isLikeNone(station_id) ? 0 : passStringToWasm0(station_id, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        var len2 = WASM_VECTOR_LEN;
        const ret = wasm.doc_recompose_for_kerning_pair(handle, ptr0, len0, ptr1, len1, ptr2, len2, publish_mode);
        var ptr4 = ret[0];
        var len4 = ret[1];
        if (ret[3]) {
            ptr4 = 0; len4 = 0;
            throw takeFromExternrefTable0(ret[2]);
        }
        deferred5_0 = ptr4;
        deferred5_1 = len4;
        return getStringFromWasm0(ptr4, len4);
    } finally {
        wasm.__wbindgen_free(deferred5_0, deferred5_1, 1);
    }
}

/**
 * Same as `doc_recompose_for_kerning_pair`, returning compact per-layer diffs
 * so `PatchSyncEngine` can record derived edits when recording is active.
 * @param {number} handle
 * @param {string} first_key
 * @param {string} second_key
 * @param {string | null | undefined} station_id
 * @param {number} publish_mode
 * @returns {string}
 */
export function doc_recompose_for_kerning_pair_with_diff(handle, first_key, second_key, station_id, publish_mode) {
    let deferred5_0;
    let deferred5_1;
    try {
        const ptr0 = passStringToWasm0(first_key, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        const ptr1 = passStringToWasm0(second_key, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len1 = WASM_VECTOR_LEN;
        var ptr2 = isLikeNone(station_id) ? 0 : passStringToWasm0(station_id, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        var len2 = WASM_VECTOR_LEN;
        const ret = wasm.doc_recompose_for_kerning_pair_with_diff(handle, ptr0, len0, ptr1, len1, ptr2, len2, publish_mode);
        var ptr4 = ret[0];
        var len4 = ret[1];
        if (ret[3]) {
            ptr4 = 0; len4 = 0;
            throw takeFromExternrefTable0(ret[2]);
        }
        deferred5_0 = ptr4;
        deferred5_1 = len4;
        return getStringFromWasm0(ptr4, len4);
    } finally {
        wasm.__wbindgen_free(deferred5_0, deferred5_1, 1);
    }
}

/**
 * Resolve effective LTR kerning between `(left_glyph, right_glyph)` at `station_id`.
 * @param {number} handle
 * @param {string} station_id
 * @param {string} left_glyph
 * @param {string} right_glyph
 * @returns {number}
 */
export function doc_resolve_ltr_kerning(handle, station_id, left_glyph, right_glyph) {
    const ptr0 = passStringToWasm0(station_id, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
    const len0 = WASM_VECTOR_LEN;
    const ptr1 = passStringToWasm0(left_glyph, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
    const len1 = WASM_VECTOR_LEN;
    const ptr2 = passStringToWasm0(right_glyph, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
    const len2 = WASM_VECTOR_LEN;
    const ret = wasm.doc_resolve_ltr_kerning(handle, ptr0, len0, ptr1, len1, ptr2, len2);
    return ret;
}

/**
 * @param {number} handle
 * @returns {number}
 */
export function doc_revision(handle) {
    const ret = wasm.doc_revision(handle);
    return ret;
}

/**
 * @param {number} handle
 * @param {string} path_json
 * @param {number} value
 * @returns {boolean}
 */
export function doc_set_f64(handle, path_json, value) {
    const ptr0 = passStringToWasm0(path_json, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
    const len0 = WASM_VECTOR_LEN;
    const ret = wasm.doc_set_f64(handle, ptr0, len0, value);
    if (ret[2]) {
        throw takeFromExternrefTable0(ret[1]);
    }
    return ret[0] !== 0;
}

/**
 * Coarse-grained single-call cascading edit: set direct LSB + recompose cascade.
 * @param {number} handle
 * @param {number} glyph_idx
 * @param {number} layer_idx
 * @param {number} target_lsb
 * @param {number} publish_mode
 * @returns {string}
 */
export function doc_set_lsb_and_cascade(handle, glyph_idx, layer_idx, target_lsb, publish_mode) {
    let deferred2_0;
    let deferred2_1;
    try {
        const ret = wasm.doc_set_lsb_and_cascade(handle, glyph_idx, layer_idx, target_lsb, publish_mode);
        var ptr1 = ret[0];
        var len1 = ret[1];
        if (ret[3]) {
            ptr1 = 0; len1 = 0;
            throw takeFromExternrefTable0(ret[2]);
        }
        deferred2_0 = ptr1;
        deferred2_1 = len1;
        return getStringFromWasm0(ptr1, len1);
    } finally {
        wasm.__wbindgen_free(deferred2_0, deferred2_1, 1);
    }
}

/**
 * @param {number} handle
 * @param {string} path_json
 * @param {string} value_json
 * @returns {boolean}
 */
export function doc_set_path_json(handle, path_json, value_json) {
    const ptr0 = passStringToWasm0(path_json, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
    const len0 = WASM_VECTOR_LEN;
    const ptr1 = passStringToWasm0(value_json, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
    const len1 = WASM_VECTOR_LEN;
    const ret = wasm.doc_set_path_json(handle, ptr0, len0, ptr1, len1);
    if (ret[2]) {
        throw takeFromExternrefTable0(ret[1]);
    }
    return ret[0] !== 0;
}

/**
 * Coarse-grained single-call cascading edit: set direct RSB + recompose cascade.
 * @param {number} handle
 * @param {number} glyph_idx
 * @param {number} layer_idx
 * @param {number} target_rsb
 * @param {number} publish_mode
 * @returns {string}
 */
export function doc_set_rsb_and_cascade(handle, glyph_idx, layer_idx, target_rsb, publish_mode) {
    let deferred2_0;
    let deferred2_1;
    try {
        const ret = wasm.doc_set_rsb_and_cascade(handle, glyph_idx, layer_idx, target_rsb, publish_mode);
        var ptr1 = ret[0];
        var len1 = ret[1];
        if (ret[3]) {
            ptr1 = 0; len1 = 0;
            throw takeFromExternrefTable0(ret[2]);
        }
        deferred2_0 = ptr1;
        deferred2_1 = len1;
        return getStringFromWasm0(ptr1, len1);
    } finally {
        wasm.__wbindgen_free(deferred2_0, deferred2_1, 1);
    }
}

/**
 * Coarse-grained single-call cascading edit: set advance width + recompose cascade.
 * @param {number} handle
 * @param {number} glyph_idx
 * @param {number} layer_idx
 * @param {number} width
 * @param {number} publish_mode
 * @returns {string}
 */
export function doc_set_width_and_cascade(handle, glyph_idx, layer_idx, width, publish_mode) {
    let deferred2_0;
    let deferred2_1;
    try {
        const ret = wasm.doc_set_width_and_cascade(handle, glyph_idx, layer_idx, width, publish_mode);
        var ptr1 = ret[0];
        var len1 = ret[1];
        if (ret[3]) {
            ptr1 = 0; len1 = 0;
            throw takeFromExternrefTable0(ret[2]);
        }
        deferred2_0 = ptr1;
        deferred2_1 = len1;
        return getStringFromWasm0(ptr1, len1);
    } finally {
        wasm.__wbindgen_free(deferred2_0, deferred2_1, 1);
    }
}

/**
 * @param {number} handle
 * @param {string} text
 * @param {string} location_json
 * @param {string} features_json
 * @returns {string}
 */
export function doc_shape(handle, text, location_json, features_json) {
    let deferred5_0;
    let deferred5_1;
    try {
        const ptr0 = passStringToWasm0(text, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        const ptr1 = passStringToWasm0(location_json, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len1 = WASM_VECTOR_LEN;
        const ptr2 = passStringToWasm0(features_json, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len2 = WASM_VECTOR_LEN;
        const ret = wasm.doc_shape(handle, ptr0, len0, ptr1, len1, ptr2, len2);
        var ptr4 = ret[0];
        var len4 = ret[1];
        if (ret[3]) {
            ptr4 = 0; len4 = 0;
            throw takeFromExternrefTable0(ret[2]);
        }
        deferred5_0 = ptr4;
        deferred5_1 = len4;
        return getStringFromWasm0(ptr4, len4);
    } finally {
        wasm.__wbindgen_free(deferred5_0, deferred5_1, 1);
    }
}

/**
 * @param {number} handle
 * @returns {string}
 */
export function doc_to_json(handle) {
    let deferred2_0;
    let deferred2_1;
    try {
        const ret = wasm.doc_to_json(handle);
        var ptr1 = ret[0];
        var len1 = ret[1];
        if (ret[3]) {
            ptr1 = 0; len1 = 0;
            throw takeFromExternrefTable0(ret[2]);
        }
        deferred2_0 = ptr1;
        deferred2_1 = len1;
        return getStringFromWasm0(ptr1, len1);
    } finally {
        wasm.__wbindgen_free(deferred2_0, deferred2_1, 1);
    }
}

/**
 * @param {number} handle
 * @param {string} path_json
 * @returns {number}
 */
export function doc_value_kind(handle, path_json) {
    const ptr0 = passStringToWasm0(path_json, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
    const len0 = WASM_VECTOR_LEN;
    const ret = wasm.doc_value_kind(handle, ptr0, len0);
    if (ret[2]) {
        throw takeFromExternrefTable0(ret[1]);
    }
    return ret[0];
}

/**
 * @param {string} layer_targets_json
 * @returns {string}
 */
export function dump_layer_state_json(layer_targets_json) {
    let deferred3_0;
    let deferred3_1;
    try {
        const ptr0 = passStringToWasm0(layer_targets_json, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.dump_layer_state_json(ptr0, len0);
        var ptr2 = ret[0];
        var len2 = ret[1];
        if (ret[3]) {
            ptr2 = 0; len2 = 0;
            throw takeFromExternrefTable0(ret[2]);
        }
        deferred3_0 = ptr2;
        deferred3_1 = len2;
        return getStringFromWasm0(ptr2, len2);
    } finally {
        wasm.__wbindgen_free(deferred3_0, deferred3_1, 1);
    }
}

/**
 * Return read-only summaries of every worker font cache for live diagnostics.
 *
 * The dump intentionally includes the full feature payload and glyph-name
 * universes, which lets callers compare the Y.Doc, JSON, and native caches
 * after an incremental update without mutating any cache state.
 * @returns {string}
 */
export function dump_worker_cache_state_json() {
    let deferred2_0;
    let deferred2_1;
    try {
        const ret = wasm.dump_worker_cache_state_json();
        var ptr1 = ret[0];
        var len1 = ret[1];
        if (ret[3]) {
            ptr1 = 0; len1 = 0;
            throw takeFromExternrefTable0(ret[2]);
        }
        deferred2_0 = ptr1;
        deferred2_1 = len1;
        return getStringFromWasm0(ptr1, len1);
    } finally {
        wasm.__wbindgen_free(deferred2_0, deferred2_1, 1);
    }
}

/**
 * Serialize the worker's complete cached `FONT_CACHE` directly as `.babelfont` JSON.
 * @returns {string}
 */
export function export_cached_font_as_babelfont_json() {
    let deferred2_0;
    let deferred2_1;
    try {
        const ret = wasm.export_cached_font_as_babelfont_json();
        var ptr1 = ret[0];
        var len1 = ret[1];
        if (ret[3]) {
            ptr1 = 0; len1 = 0;
            throw takeFromExternrefTable0(ret[2]);
        }
        deferred2_0 = ptr1;
        deferred2_1 = len1;
        return getStringFromWasm0(ptr1, len1);
    } finally {
        wasm.__wbindgen_free(deferred2_0, deferred2_1, 1);
    }
}

/**
 * Run FIP001 boolean subtraction on the cached font and return per-layer
 * outline fingerprints for `glyph_name`. Does not run DropIncompatiblePaths.
 * @param {string} glyph_name
 * @returns {any}
 */
export function filtered_boolean_fingerprints(glyph_name) {
    const ptr0 = passStringToWasm0(glyph_name, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
    const len0 = WASM_VECTOR_LEN;
    const ret = wasm.filtered_boolean_fingerprints(ptr0, len0);
    if (ret[2]) {
        throw takeFromExternrefTable0(ret[1]);
    }
    return takeFromExternrefTable0(ret[0]);
}

/**
 * Read-only retained-size walks for Rust worker caches.
 * Does not serialize full font JSON, encode the Y.Doc, or mutate cache state.
 * @returns {string}
 */
export function get_cache_memory_stats() {
    let deferred2_0;
    let deferred2_1;
    try {
        const ret = wasm.get_cache_memory_stats();
        var ptr1 = ret[0];
        var len1 = ret[1];
        if (ret[3]) {
            ptr1 = 0; len1 = 0;
            throw takeFromExternrefTable0(ret[2]);
        }
        deferred2_0 = ptr1;
        deferred2_1 = len1;
        return getStringFromWasm0(ptr1, len1);
    } finally {
        wasm.__wbindgen_free(deferred2_0, deferred2_1, 1);
    }
}

/**
 * Retrieve compiled font bytes from the dedicated debug bytes cache.
 * @param {string} font_hash
 * @returns {Uint8Array}
 */
export function get_debug_cached_font_bytes(font_hash) {
    const ptr0 = passStringToWasm0(font_hash, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
    const len0 = WASM_VECTOR_LEN;
    const ret = wasm.get_debug_cached_font_bytes(ptr0, len0);
    if (ret[3]) {
        throw takeFromExternrefTable0(ret[2]);
    }
    var v2 = getArrayU8FromWasm0(ret[0], ret[1]).slice();
    wasm.__wbindgen_free(ret[0], ret[1] * 1, 1);
    return v2;
}

/**
 * @param {Uint8Array} font_bytes
 * @returns {string}
 */
export function get_font_axes(font_bytes) {
    let deferred3_0;
    let deferred3_1;
    try {
        const ptr0 = passArray8ToWasm0(font_bytes, wasm.__wbindgen_malloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.get_font_axes(ptr0, len0);
        var ptr2 = ret[0];
        var len2 = ret[1];
        if (ret[3]) {
            ptr2 = 0; len2 = 0;
            throw takeFromExternrefTable0(ret[2]);
        }
        deferred3_0 = ptr2;
        deferred3_1 = len2;
        return getStringFromWasm0(ptr2, len2);
    } finally {
        wasm.__wbindgen_free(deferred3_0, deferred3_1, 1);
    }
}

/**
 * @param {Uint8Array} font_bytes
 * @returns {string}
 */
export function get_font_features_with_tables(font_bytes) {
    let deferred3_0;
    let deferred3_1;
    try {
        const ptr0 = passArray8ToWasm0(font_bytes, wasm.__wbindgen_malloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.get_font_features_with_tables(ptr0, len0);
        var ptr2 = ret[0];
        var len2 = ret[1];
        if (ret[3]) {
            ptr2 = 0; len2 = 0;
            throw takeFromExternrefTable0(ret[2]);
        }
        deferred3_0 = ptr2;
        deferred3_1 = len2;
        return getStringFromWasm0(ptr2, len2);
    } finally {
        wasm.__wbindgen_free(deferred3_0, deferred3_1, 1);
    }
}

/**
 * @param {Uint8Array} font_bytes
 * @param {number} glyph_id
 * @returns {string}
 */
export function get_glyph_name(font_bytes, glyph_id) {
    let deferred3_0;
    let deferred3_1;
    try {
        const ptr0 = passArray8ToWasm0(font_bytes, wasm.__wbindgen_malloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.get_glyph_name(ptr0, len0, glyph_id);
        var ptr2 = ret[0];
        var len2 = ret[1];
        if (ret[3]) {
            ptr2 = 0; len2 = 0;
            throw takeFromExternrefTable0(ret[2]);
        }
        deferred3_0 = ptr2;
        deferred3_1 = len2;
        return getStringFromWasm0(ptr2, len2);
    } finally {
        wasm.__wbindgen_free(deferred3_0, deferred3_1, 1);
    }
}

/**
 * @param {Uint8Array} font_bytes
 * @returns {string[]}
 */
export function get_glyph_order(font_bytes) {
    const ptr0 = passArray8ToWasm0(font_bytes, wasm.__wbindgen_malloc);
    const len0 = WASM_VECTOR_LEN;
    const ret = wasm.get_glyph_order(ptr0, len0);
    if (ret[3]) {
        throw takeFromExternrefTable0(ret[2]);
    }
    var v2 = getArrayJsValueFromWasm0(ret[0], ret[1]).slice();
    wasm.__wbindgen_free(ret[0], ret[1] * 4, 4);
    return v2;
}

/**
 * Hydrate a batch of glyphs directly from `FONT_CACHE` as a JSON array string.
 * @param {string} glyph_names_json
 * @returns {string}
 */
export function get_glyphs_json_batch(glyph_names_json) {
    let deferred3_0;
    let deferred3_1;
    try {
        const ptr0 = passStringToWasm0(glyph_names_json, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.get_glyphs_json_batch(ptr0, len0);
        var ptr2 = ret[0];
        var len2 = ret[1];
        if (ret[3]) {
            ptr2 = 0; len2 = 0;
            throw takeFromExternrefTable0(ret[2]);
        }
        deferred3_0 = ptr2;
        deferred3_1 = len2;
        return getStringFromWasm0(ptr2, len2);
    } finally {
        wasm.__wbindgen_free(deferred3_0, deferred3_1, 1);
    }
}

/**
 * Get outlines for multiple glyphs with optional component flattening
 *
 * Requires that a font has been stored via store_font() first.
 *
 * # Arguments
 * * `glyph_names_json` - JSON array of glyph names, e.g., '["A", "B", "C"]'
 * * `location_json` - JSON object with axis tags and values in USER SPACE, e.g., '{"wght": 400.0}'. Empty object '{}' uses default location.
 * * `flatten_components` - If true, resolves and flattens all components into paths
 *
 * # Returns
 * * `String` - JSON array of glyph outline data: '[{"name": "A", "width": 600, "shapes": [...], "bounds": {...}}, ...]'
 * @param {string} glyph_names_json
 * @param {string} location_json
 * @param {boolean} flatten_components
 * @returns {string}
 */
export function get_glyphs_outlines(glyph_names_json, location_json, flatten_components) {
    let deferred4_0;
    let deferred4_1;
    try {
        const ptr0 = passStringToWasm0(glyph_names_json, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        const ptr1 = passStringToWasm0(location_json, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len1 = WASM_VECTOR_LEN;
        const ret = wasm.get_glyphs_outlines(ptr0, len0, ptr1, len1, flatten_components);
        var ptr3 = ret[0];
        var len3 = ret[1];
        if (ret[3]) {
            ptr3 = 0; len3 = 0;
            throw takeFromExternrefTable0(ret[2]);
        }
        deferred4_0 = ptr3;
        deferred4_1 = len3;
        return getStringFromWasm0(ptr3, len3);
    } finally {
        wasm.__wbindgen_free(deferred4_0, deferred4_1, 1);
    }
}

/**
 * Compact binary overview outlines (direct Canvas2D path commands + bounds),
 * eliminating JSON serialization/parsing and duplicate component flattening.
 * @param {string} glyph_names_json
 * @param {string} location_json
 * @returns {Uint8Array}
 */
export function get_glyphs_overview_binary(glyph_names_json, location_json) {
    const ptr0 = passStringToWasm0(glyph_names_json, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
    const len0 = WASM_VECTOR_LEN;
    const ptr1 = passStringToWasm0(location_json, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
    const len1 = WASM_VECTOR_LEN;
    const ret = wasm.get_glyphs_overview_binary(ptr0, len0, ptr1, len1);
    if (ret[3]) {
        throw takeFromExternrefTable0(ret[2]);
    }
    var v3 = getArrayU8FromWasm0(ret[0], ret[1]).slice();
    wasm.__wbindgen_free(ret[0], ret[1] * 1, 1);
    return v3;
}

/**
 * Compute layout closure for a set of glyphs
 *
 * Given a set of glyph names, returns all glyphs that are referenced
 * in OpenType layout features (GSUB substitutions only). This includes
 * substitution targets, ligature components, and alternate forms.
 *
 * Requires that a font has been stored via store_font() first.
 *
 * # Arguments
 * * `glyph_names_json` - JSON array of glyph names, e.g., '["A", "B", "C"]'
 *
 * # Returns
 * * `String` - JSON array of all glyphs in the closure set (sorted)
 *
 * # Example
 * ```javascript
 * // JavaScript usage:
 * const initialGlyphs = ["a", "b"];
 * const closure = JSON.parse(wasmModule.get_layout_closure(JSON.stringify(initialGlyphs)));
 * // closure might be: ["a", "b", "a.sc", "b.sc", "a.alt", ...]
 * ```
 * @param {string} glyph_names_json
 * @returns {string}
 */
export function get_layout_closure(glyph_names_json) {
    let deferred3_0;
    let deferred3_1;
    try {
        const ptr0 = passStringToWasm0(glyph_names_json, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.get_layout_closure(ptr0, len0);
        var ptr2 = ret[0];
        var len2 = ret[1];
        if (ret[3]) {
            ptr2 = 0; len2 = 0;
            throw takeFromExternrefTable0(ret[2]);
        }
        deferred3_0 = ptr2;
        deferred3_1 = len2;
        return getStringFromWasm0(ptr2, len2);
    } finally {
        wasm.__wbindgen_free(deferred3_0, deferred3_1, 1);
    }
}

/**
 * @param {Uint8Array} font_bytes
 * @returns {string}
 */
export function get_stylistic_set_names(font_bytes) {
    let deferred3_0;
    let deferred3_1;
    try {
        const ptr0 = passArray8ToWasm0(font_bytes, wasm.__wbindgen_malloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.get_stylistic_set_names(ptr0, len0);
        var ptr2 = ret[0];
        var len2 = ret[1];
        if (ret[3]) {
            ptr2 = 0; len2 = 0;
            throw takeFromExternrefTable0(ret[2]);
        }
        deferred3_0 = ptr2;
        deferred3_1 = len2;
        return getStringFromWasm0(ptr2, len2);
    } finally {
        wasm.__wbindgen_free(deferred3_0, deferred3_1, 1);
    }
}

/**
 * Register compiled TTF bytes in the `harfrust` font store. Returns a monotonic font ID.
 * @param {Uint8Array} ttf_bytes
 * @returns {number}
 */
export function harfrust_create_font(ttf_bytes) {
    const ptr0 = passArray8ToWasm0(ttf_bytes, wasm.__wbindgen_malloc);
    const len0 = WASM_VECTOR_LEN;
    const ret = wasm.harfrust_create_font(ptr0, len0);
    if (ret[2]) {
        throw takeFromExternrefTable0(ret[1]);
    }
    return ret[0] >>> 0;
}

/**
 * Destroy a registered `harfrust` font handle.
 * @param {number} font_id
 */
export function harfrust_destroy_font(font_id) {
    wasm.harfrust_destroy_font(font_id);
}

/**
 * Return horizontal advance width for `glyph_id` at current variations (`skrifa`).
 * @param {number} font_id
 * @param {number} glyph_id
 * @returns {number}
 */
export function harfrust_glyph_h_advance(font_id, glyph_id) {
    const ret = wasm.harfrust_glyph_h_advance(font_id, glyph_id);
    return ret;
}

/**
 * Return glyph name for `glyph_id` from the `post` table (matching `hbFont.glyphName(gid)`).
 * @param {number} font_id
 * @param {number} glyph_id
 * @returns {string}
 */
export function harfrust_glyph_name(font_id, glyph_id) {
    let deferred1_0;
    let deferred1_1;
    try {
        const ret = wasm.harfrust_glyph_name(font_id, glyph_id);
        deferred1_0 = ret[0];
        deferred1_1 = ret[1];
        return getStringFromWasm0(ret[0], ret[1]);
    } finally {
        wasm.__wbindgen_free(deferred1_0, deferred1_1, 1);
    }
}

/**
 * Return SVG path string (`M...L...Q...C...Z`) for `glyph_id` at current variations (`skrifa`).
 * @param {number} font_id
 * @param {number} glyph_id
 * @returns {string}
 */
export function harfrust_glyph_to_path(font_id, glyph_id) {
    let deferred1_0;
    let deferred1_1;
    try {
        const ret = wasm.harfrust_glyph_to_path(font_id, glyph_id);
        deferred1_0 = ret[0];
        deferred1_1 = ret[1];
        return getStringFromWasm0(ret[0], ret[1]);
    } finally {
        wasm.__wbindgen_free(deferred1_0, deferred1_1, 1);
    }
}

/**
 * Set OpenType variation coordinates (`{"wght": 700, "wdth": 100}`) on a `harfrust` font.
 * @param {number} font_id
 * @param {string} variations_json
 */
export function harfrust_set_variations(font_id, variations_json) {
    const ptr0 = passStringToWasm0(variations_json, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
    const len0 = WASM_VECTOR_LEN;
    const ret = wasm.harfrust_set_variations(font_id, ptr0, len0);
    if (ret[1]) {
        throw takeFromExternrefTable0(ret[0]);
    }
}

/**
 * Shape `text` using the cached `harfrust` font and return a packed `Int32Array`
 * of `[g, cl, ax, ay, dx, dy, ...]` with UTF-16 code-unit cluster offsets.
 * @param {number} font_id
 * @param {string} text
 * @param {string} features_str
 * @param {string} direction
 * @param {string} script
 * @param {string} language
 * @returns {Int32Array}
 */
export function harfrust_shape(font_id, text, features_str, direction, script, language) {
    const ptr0 = passStringToWasm0(text, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
    const len0 = WASM_VECTOR_LEN;
    const ptr1 = passStringToWasm0(features_str, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
    const len1 = WASM_VECTOR_LEN;
    const ptr2 = passStringToWasm0(direction, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
    const len2 = WASM_VECTOR_LEN;
    const ptr3 = passStringToWasm0(script, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
    const len3 = WASM_VECTOR_LEN;
    const ptr4 = passStringToWasm0(language, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
    const len4 = WASM_VECTOR_LEN;
    const ret = wasm.harfrust_shape(font_id, ptr0, len0, ptr1, len1, ptr2, len2, ptr3, len3, ptr4, len4);
    if (ret[3]) {
        throw takeFromExternrefTable0(ret[2]);
    }
    var v6 = getArrayI32FromWasm0(ret[0], ret[1]).slice();
    wasm.__wbindgen_free(ret[0], ret[1] * 4, 4);
    return v6;
}

export function init() {
    wasm.init();
}

/**
 * Initialize (or re-initialize) the Rust Y.Doc from a full Yjs binary state
 * and rebuild all font caches from the resulting JSON.
 *
 * Use this:
 * - After undo/redo (instead of the expensive `store_font` full-JSON path)
 * - After receiving a remote full-state sync from another window
 *
 * The Yjs binary state is typically 20-40 % smaller than the equivalent
 * babelfont JSON string, so data transfer from the JS thread to the WASM
 * worker is significantly cheaper.
 * @param {Uint8Array} state_update
 */
export function init_ydoc_from_state(state_update) {
    const ptr0 = passArray8ToWasm0(state_update, wasm.__wbindgen_malloc);
    const len0 = WASM_VECTOR_LEN;
    const ret = wasm.init_ydoc_from_state(ptr0, len0);
    if (ret[1]) {
        throw takeFromExternrefTable0(ret[0]);
    }
}

/**
 * Inspect a previously compiled debug font by stable hash and return compact
 * deterministic JSON values in the same order as the requested paths.
 * @param {string} font_hash
 * @param {string} request_json
 * @returns {string}
 */
export function inspect_debug_cached_font(font_hash, request_json) {
    let deferred4_0;
    let deferred4_1;
    try {
        const ptr0 = passStringToWasm0(font_hash, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        const ptr1 = passStringToWasm0(request_json, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len1 = WASM_VECTOR_LEN;
        const ret = wasm.inspect_debug_cached_font(ptr0, len0, ptr1, len1);
        var ptr3 = ret[0];
        var len3 = ret[1];
        if (ret[3]) {
            ptr3 = 0; len3 = 0;
            throw takeFromExternrefTable0(ret[2]);
        }
        deferred4_0 = ptr3;
        deferred4_1 = len3;
        return getStringFromWasm0(ptr3, len3);
    } finally {
        wasm.__wbindgen_free(deferred4_0, deferred4_1, 1);
    }
}

/**
 * Interpolate a glyph at a specific location in design space
 *
 * Requires that a font has been stored via store_font() first.
 *
 * # Arguments
 * * `glyph_name` - Name of the glyph to interpolate
 * * `location_json` - JSON object with axis tags and values in USER SPACE, e.g., '{"wght": 550.0, "wdth": 100.0}'
 *
 * # Returns
 * * `String` - JSON representation of the interpolated Layer
 * @param {string} glyph_name
 * @param {string} location_json
 * @param {boolean} extrapolate
 * @param {string} root_layer_ids_json
 * @returns {string}
 */
export function interpolate_glyph(glyph_name, location_json, extrapolate, root_layer_ids_json) {
    let deferred5_0;
    let deferred5_1;
    try {
        const ptr0 = passStringToWasm0(glyph_name, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        const ptr1 = passStringToWasm0(location_json, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len1 = WASM_VECTOR_LEN;
        const ptr2 = passStringToWasm0(root_layer_ids_json, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len2 = WASM_VECTOR_LEN;
        const ret = wasm.interpolate_glyph(ptr0, len0, ptr1, len1, extrapolate, ptr2, len2);
        var ptr4 = ret[0];
        var len4 = ret[1];
        if (ret[3]) {
            ptr4 = 0; len4 = 0;
            throw takeFromExternrefTable0(ret[2]);
        }
        deferred5_0 = ptr4;
        deferred5_1 = len4;
        return getStringFromWasm0(ptr4, len4);
    } finally {
        wasm.__wbindgen_free(deferred5_0, deferred5_1, 1);
    }
}

/**
 * @returns {boolean}
 */
export function is_shared_memory_unified_mode() {
    const ret = wasm.is_shared_memory_unified_mode();
    return ret !== 0;
}

/**
 * List the immediate children beneath a supported binary-font collection path.
 * @param {string} font_hash
 * @param {string} request_json
 * @returns {string}
 */
export function list_debug_cached_font_children(font_hash, request_json) {
    let deferred4_0;
    let deferred4_1;
    try {
        const ptr0 = passStringToWasm0(font_hash, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        const ptr1 = passStringToWasm0(request_json, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len1 = WASM_VECTOR_LEN;
        const ret = wasm.list_debug_cached_font_children(ptr0, len0, ptr1, len1);
        var ptr3 = ret[0];
        var len3 = ret[1];
        if (ret[3]) {
            ptr3 = 0; len3 = 0;
            throw takeFromExternrefTable0(ret[2]);
        }
        deferred4_0 = ptr3;
        deferred4_1 = len3;
        return getStringFromWasm0(ptr3, len3);
    } finally {
        wasm.__wbindgen_free(deferred4_0, deferred4_1, 1);
    }
}

/**
 * Loads designspace glyphs from their `.glif` files alone, across all
 * masters. Only layers and codepoints are meaningful. Returns a JSON array of
 * babelfont glyphs.
 * @param {string} document
 * @param {string} layout_entries_json
 * @param {string} glifs_json
 * @param {string} glyph_names_json
 * @returns {string}
 */
export function load_designspace_glyphs(document, layout_entries_json, glifs_json, glyph_names_json) {
    let deferred6_0;
    let deferred6_1;
    try {
        const ptr0 = passStringToWasm0(document, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        const ptr1 = passStringToWasm0(layout_entries_json, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len1 = WASM_VECTOR_LEN;
        const ptr2 = passStringToWasm0(glifs_json, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len2 = WASM_VECTOR_LEN;
        const ptr3 = passStringToWasm0(glyph_names_json, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len3 = WASM_VECTOR_LEN;
        const ret = wasm.load_designspace_glyphs(ptr0, len0, ptr1, len1, ptr2, len2, ptr3, len3);
        var ptr5 = ret[0];
        var len5 = ret[1];
        if (ret[3]) {
            ptr5 = 0; len5 = 0;
            throw takeFromExternrefTable0(ret[2]);
        }
        deferred6_0 = ptr5;
        deferred6_1 = len5;
        return getStringFromWasm0(ptr5, len5);
    } finally {
        wasm.__wbindgen_free(deferred6_0, deferred6_1, 1);
    }
}

/**
 * Loads `.glyphspackage` glyphs from their glyph files alone, with the font
 * context of the package's `fontinfo.plist`.
 *
 * Returns `{ "glyphs": [babelfont glyph], "kernGroups": { name: [first, second] } }`,
 * the kerning groups each glyph's file puts it in (`null` for none).
 * @param {string} fontinfo
 * @param {string} glyph_files_json
 * @returns {string}
 */
export function load_glyphspackage_glyphs(fontinfo, glyph_files_json) {
    let deferred4_0;
    let deferred4_1;
    try {
        const ptr0 = passStringToWasm0(fontinfo, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        const ptr1 = passStringToWasm0(glyph_files_json, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len1 = WASM_VECTOR_LEN;
        const ret = wasm.load_glyphspackage_glyphs(ptr0, len0, ptr1, len1);
        var ptr3 = ret[0];
        var len3 = ret[1];
        if (ret[3]) {
            ptr3 = 0; len3 = 0;
            throw takeFromExternrefTable0(ret[2]);
        }
        deferred4_0 = ptr3;
        deferred4_1 = len3;
        return getStringFromWasm0(ptr3, len3);
    } finally {
        wasm.__wbindgen_free(deferred4_0, deferred4_1, 1);
    }
}

/**
 * Loads UFO glyphs from their `.glif` files alone, with layers assigned to
 * the master `master_id`. Only layers and codepoints are meaningful; the
 * rest of a UFO glyph lives in its `lib.plist`. Returns a JSON array of
 * babelfont glyphs.
 * @param {string} layout_entries_json
 * @param {string} glifs_json
 * @param {string} glyph_names_json
 * @param {string} master_id
 * @returns {string}
 */
export function load_ufo_glyphs(layout_entries_json, glifs_json, glyph_names_json, master_id) {
    let deferred6_0;
    let deferred6_1;
    try {
        const ptr0 = passStringToWasm0(layout_entries_json, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        const ptr1 = passStringToWasm0(glifs_json, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len1 = WASM_VECTOR_LEN;
        const ptr2 = passStringToWasm0(glyph_names_json, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len2 = WASM_VECTOR_LEN;
        const ptr3 = passStringToWasm0(master_id, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len3 = WASM_VECTOR_LEN;
        const ret = wasm.load_ufo_glyphs(ptr0, len0, ptr1, len1, ptr2, len2, ptr3, len3);
        var ptr5 = ret[0];
        var len5 = ret[1];
        if (ret[3]) {
            ptr5 = 0; len5 = 0;
            throw takeFromExternrefTable0(ret[2]);
        }
        deferred6_0 = ptr5;
        deferred6_1 = len5;
        return getStringFromWasm0(ptr5, len5);
    } finally {
        wasm.__wbindgen_free(deferred6_0, deferred6_1, 1);
    }
}

/**
 * Merge `font-core` metadata + seeded glyph shards into the existing complete
 * `FONT_CACHE` (used for local sparse opens so untouched local glyphs remain
 * resident for compilation, overview rendering, and local save).
 */
export function merge_ydoc_set_into_font_cache() {
    const ret = wasm.merge_ydoc_set_into_font_cache();
    if (ret[1]) {
        throw takeFromExternrefTable0(ret[0]);
    }
}

/**
 * @param {string} filename
 * @param {any} contents
 * @returns {string}
 */
export function open_font_file(filename, contents) {
    let deferred3_0;
    let deferred3_1;
    try {
        const ptr0 = passStringToWasm0(filename, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.open_font_file(ptr0, len0, contents);
        var ptr2 = ret[0];
        var len2 = ret[1];
        if (ret[3]) {
            ptr2 = 0; len2 = 0;
            throw takeFromExternrefTable0(ret[2]);
        }
        deferred3_0 = ptr2;
        deferred3_1 = len2;
        return getStringFromWasm0(ptr2, len2);
    } finally {
        wasm.__wbindgen_free(deferred3_0, deferred3_1, 1);
    }
}

/**
 * Zero-monolithic-JSON local sparse open: parses the source ONCE into
 * `FONT_CACHE`, populates `CANONICAL_GLYPH_INDEX_CACHE` & feature caches,
 * and returns only `{ coreFontJson, glyphOrder, glyphCatalog }` (no drawings).
 * @param {string} filename
 * @param {any} contents
 * @returns {string}
 */
export function open_font_file_sparse(filename, contents) {
    let deferred3_0;
    let deferred3_1;
    try {
        const ptr0 = passStringToWasm0(filename, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.open_font_file_sparse(ptr0, len0, contents);
        var ptr2 = ret[0];
        var len2 = ret[1];
        if (ret[3]) {
            ptr2 = 0; len2 = 0;
            throw takeFromExternrefTable0(ret[2]);
        }
        deferred3_0 = ptr2;
        deferred3_1 = len2;
        return getStringFromWasm0(ptr2, len2);
    } finally {
        wasm.__wbindgen_free(deferred3_0, deferred3_1, 1);
    }
}

/**
 * @param {string} glyph_ids_json
 */
export function patch_seeded_glyph_shards_into_font_cache(glyph_ids_json) {
    const ptr0 = passStringToWasm0(glyph_ids_json, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
    const len0 = WASM_VECTOR_LEN;
    const ret = wasm.patch_seeded_glyph_shards_into_font_cache(ptr0, len0);
    if (ret[1]) {
        throw takeFromExternrefTable0(ret[0]);
    }
}

/**
 * Prime the committed-state debug layout-closure cache on a lane isolated
 * from the normal editing compile's last-closure pointer.
 * @param {string} glyph_names_json
 * @returns {number}
 */
export function prime_debug_layout_closure_cache(glyph_names_json) {
    const ptr0 = passStringToWasm0(glyph_names_json, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
    const len0 = WASM_VECTOR_LEN;
    const ret = wasm.prime_debug_layout_closure_cache(ptr0, len0);
    if (ret[2]) {
        throw takeFromExternrefTable0(ret[1]);
    }
    return ret[0] >>> 0;
}

/**
 * Prime Rust layout-closure cache and mark it as the current closure subset.
 * Returns number of glyphs in the resolved closure subset.
 * @param {string} font_revision
 * @param {string} glyph_names_json
 * @returns {number}
 */
export function prime_layout_closure_cache(font_revision, glyph_names_json) {
    const ptr0 = passStringToWasm0(font_revision, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
    const len0 = WASM_VECTOR_LEN;
    const ptr1 = passStringToWasm0(glyph_names_json, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
    const len1 = WASM_VECTOR_LEN;
    const ret = wasm.prime_layout_closure_cache(ptr0, len0, ptr1, len1);
    if (ret[2]) {
        throw takeFromExternrefTable0(ret[1]);
    }
    return ret[0] >>> 0;
}

/**
 * Prime the transient live-drag preview layout-closure cache.
 * @param {string} font_revision
 * @param {string} glyph_names_json
 * @returns {number}
 */
export function prime_preview_layout_closure_cache(font_revision, glyph_names_json) {
    const ptr0 = passStringToWasm0(font_revision, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
    const len0 = WASM_VECTOR_LEN;
    const ptr1 = passStringToWasm0(glyph_names_json, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
    const len1 = WASM_VECTOR_LEN;
    const ret = wasm.prime_preview_layout_closure_cache(ptr0, len0, ptr1, len1);
    if (ret[2]) {
        throw takeFromExternrefTable0(ret[1]);
    }
    return ret[0] >>> 0;
}

export function rebuild_caches_from_ydoc_set() {
    const ret = wasm.rebuild_caches_from_ydoc_set();
    if (ret[1]) {
        throw takeFromExternrefTable0(ret[0]);
    }
}

/**
 * @param {Uint8Array} base_update
 * @param {string} overrides_json
 * @param {any} base_document_updates
 * @returns {any}
 */
export function refine_layer_snapshots_yjs(base_update, overrides_json, base_document_updates) {
    const ptr0 = passArray8ToWasm0(base_update, wasm.__wbindgen_malloc);
    const len0 = WASM_VECTOR_LEN;
    const ptr1 = passStringToWasm0(overrides_json, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
    const len1 = WASM_VECTOR_LEN;
    const ret = wasm.refine_layer_snapshots_yjs(ptr0, len0, ptr1, len1, base_document_updates);
    if (ret[2]) {
        throw takeFromExternrefTable0(ret[1]);
    }
    return takeFromExternrefTable0(ret[0]);
}

/**
 * @param {string} glyph_name
 * @param {string} layer_id
 * @returns {any}
 */
export function reinterpolate_layer_yjs(glyph_name, layer_id) {
    const ptr0 = passStringToWasm0(glyph_name, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
    const len0 = WASM_VECTOR_LEN;
    const ptr1 = passStringToWasm0(layer_id, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
    const len1 = WASM_VECTOR_LEN;
    const ret = wasm.reinterpolate_layer_yjs(ptr0, len0, ptr1, len1);
    if (ret[2]) {
        throw takeFromExternrefTable0(ret[1]);
    }
    return takeFromExternrefTable0(ret[0]);
}

/**
 * @param {string} master_id
 * @returns {any}
 */
export function reinterpolate_master_layers_yjs(master_id) {
    const ptr0 = passStringToWasm0(master_id, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
    const len0 = WASM_VECTOR_LEN;
    const ret = wasm.reinterpolate_master_layers_yjs(ptr0, len0);
    if (ret[2]) {
        throw takeFromExternrefTable0(ret[1]);
    }
    return takeFromExternrefTable0(ret[0]);
}

/**
 * @param {string} master_ids_json
 * @returns {any}
 */
export function remove_masters_yjs(master_ids_json) {
    const ptr0 = passStringToWasm0(master_ids_json, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
    const len0 = WASM_VECTOR_LEN;
    const ret = wasm.remove_masters_yjs(ptr0, len0);
    if (ret[2]) {
        throw takeFromExternrefTable0(ret[1]);
    }
    return takeFromExternrefTable0(ret[0]);
}

export function reset_ydoc_set() {
    wasm.reset_ydoc_set();
}

/**
 * Reset Y.Doc state without clearing `FONT_CACHE`, so a local sparse open can
 * bind `font-core` + initial working-set shards while keeping all untouched
 * local glyphs resident in `FONT_CACHE`.
 */
export function reset_ydoc_set_preserving_font_cache() {
    wasm.reset_ydoc_set_preserving_font_cache();
}

/**
 * Serialize the worker's complete cached `FONT_CACHE` directly as a Glyphs 3
 * source file (zero JS→Rust monolithic JSON round-trip).
 * @returns {string}
 */
export function save_cached_font_as_glyphs() {
    let deferred2_0;
    let deferred2_1;
    try {
        const ret = wasm.save_cached_font_as_glyphs();
        var ptr1 = ret[0];
        var len1 = ret[1];
        if (ret[3]) {
            ptr1 = 0; len1 = 0;
            throw takeFromExternrefTable0(ret[2]);
        }
        deferred2_0 = ptr1;
        deferred2_1 = len1;
        return getStringFromWasm0(ptr1, len1);
    } finally {
        wasm.__wbindgen_free(deferred2_0, deferred2_1, 1);
    }
}

/**
 * Serialize the worker's complete cached `FONT_CACHE` as a Glyphs source file
 * in the requested format version (`3` or `4`), without mutating `FONT_CACHE`.
 * @param {number} version
 * @returns {string}
 */
export function save_cached_font_as_glyphs_with_version(version) {
    let deferred2_0;
    let deferred2_1;
    try {
        const ret = wasm.save_cached_font_as_glyphs_with_version(version);
        var ptr1 = ret[0];
        var len1 = ret[1];
        if (ret[3]) {
            ptr1 = 0; len1 = 0;
            throw takeFromExternrefTable0(ret[2]);
        }
        deferred2_0 = ptr1;
        deferred2_1 = len1;
        return getStringFromWasm0(ptr1, len1);
    } finally {
        wasm.__wbindgen_free(deferred2_0, deferred2_1, 1);
    }
}

/**
 * Serialize the worker's complete cached `FONT_CACHE` as folder source entries
 * (`"ufo"`, `"glyphspackage"`, or `"designspace"`) without JS→Rust JSON transfer.
 * @param {string} format
 * @param {string} request_json
 * @returns {string}
 */
export function save_cached_font_source_entries(format, request_json) {
    let deferred4_0;
    let deferred4_1;
    try {
        const ptr0 = passStringToWasm0(format, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        const ptr1 = passStringToWasm0(request_json, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len1 = WASM_VECTOR_LEN;
        const ret = wasm.save_cached_font_source_entries(ptr0, len0, ptr1, len1);
        var ptr3 = ret[0];
        var len3 = ret[1];
        if (ret[3]) {
            ptr3 = 0; len3 = 0;
            throw takeFromExternrefTable0(ret[2]);
        }
        deferred4_0 = ptr3;
        deferred4_1 = len3;
        return getStringFromWasm0(ptr3, len3);
    } finally {
        wasm.__wbindgen_free(deferred4_0, deferred4_1, 1);
    }
}

/**
 * Serialize a babelfont JSON string as a Glyphs 3 source file.
 *
 * Input: a babelfont JSON string (as produced by `open_font_file`).
 * Output: the textual contents of a `.glyphs` file.
 * @param {string} babelfont_json
 * @returns {string}
 */
export function save_font_as_glyphs(babelfont_json) {
    let deferred3_0;
    let deferred3_1;
    try {
        const ptr0 = passStringToWasm0(babelfont_json, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.save_font_as_glyphs(ptr0, len0);
        var ptr2 = ret[0];
        var len2 = ret[1];
        if (ret[3]) {
            ptr2 = 0; len2 = 0;
            throw takeFromExternrefTable0(ret[2]);
        }
        deferred3_0 = ptr2;
        deferred3_1 = len2;
        return getStringFromWasm0(ptr2, len2);
    } finally {
        wasm.__wbindgen_free(deferred3_0, deferred3_1, 1);
    }
}

/**
 * @param {string} format
 * @param {string} babelfont_json
 * @param {string} request_json
 * @returns {string}
 */
export function save_font_source_entries(format, babelfont_json, request_json) {
    let deferred5_0;
    let deferred5_1;
    try {
        const ptr0 = passStringToWasm0(format, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        const ptr1 = passStringToWasm0(babelfont_json, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len1 = WASM_VECTOR_LEN;
        const ptr2 = passStringToWasm0(request_json, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len2 = WASM_VECTOR_LEN;
        const ret = wasm.save_font_source_entries(ptr0, len0, ptr1, len1, ptr2, len2);
        var ptr4 = ret[0];
        var len4 = ret[1];
        if (ret[3]) {
            ptr4 = 0; len4 = 0;
            throw takeFromExternrefTable0(ret[2]);
        }
        deferred5_0 = ptr4;
        deferred5_1 = len4;
        return getStringFromWasm0(ptr4, len4);
    } finally {
        wasm.__wbindgen_free(deferred5_0, deferred5_1, 1);
    }
}

/**
 * Seed the Rust Y.Doc from a full Yjs binary state (v1 encoding) without
 * rebuilding all caches. Called immediately after `openFont` so that
 * subsequent `apply_yjs_update` calls have a baseline Y.Doc, while the
 * heavy `store_font` cache population (FeatureFile, FONT_CACHE, …) already
 * happened in the `openFont` worker handler.
 * @param {Uint8Array} state_update
 */
export function seed_ydoc(state_update) {
    const ptr0 = passArray8ToWasm0(state_update, wasm.__wbindgen_malloc);
    const len0 = WASM_VECTOR_LEN;
    const ret = wasm.seed_ydoc(ptr0, len0);
    if (ret[1]) {
        throw takeFromExternrefTable0(ret[0]);
    }
}

/**
 * @param {string} document_id
 * @param {Uint8Array} state_update
 */
export function seed_ydoc_document(document_id, state_update) {
    const ptr0 = passStringToWasm0(document_id, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
    const len0 = WASM_VECTOR_LEN;
    const ptr1 = passArray8ToWasm0(state_update, wasm.__wbindgen_malloc);
    const len1 = WASM_VECTOR_LEN;
    const ret = wasm.seed_ydoc_document(ptr0, len0, ptr1, len1);
    if (ret[1]) {
        throw takeFromExternrefTable0(ret[0]);
    }
}

/**
 * @param {string} text
 */
export function set_compile_feature_overlay(text) {
    const ptr0 = passStringToWasm0(text, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
    const len0 = WASM_VECTOR_LEN;
    wasm.set_compile_feature_overlay(ptr0, len0);
}

/**
 * Configure the maximum total size of the dedicated debug compiled-font bytes
 * cache. The caller should pass one eighth of the app memory budget.
 * @param {number} max_bytes
 */
export function set_debug_font_cache_max_bytes(max_bytes) {
    wasm.set_debug_font_cache_max_bytes(max_bytes);
}

/**
 * Set transient live-drag / keyboard-burst kerning pair overrides without
 * mutating Y.Doc or invalidating authoritative font caches.
 * @param {string} entries_json
 * @returns {string}
 */
export function set_preview_kerning_overlay(entries_json) {
    let deferred3_0;
    let deferred3_1;
    try {
        const ptr0 = passStringToWasm0(entries_json, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.set_preview_kerning_overlay(ptr0, len0);
        var ptr2 = ret[0];
        var len2 = ret[1];
        if (ret[3]) {
            ptr2 = 0; len2 = 0;
            throw takeFromExternrefTable0(ret[2]);
        }
        deferred3_0 = ptr2;
        deferred3_1 = len2;
        return getStringFromWasm0(ptr2, len2);
    } finally {
        wasm.__wbindgen_free(deferred3_0, deferred3_1, 1);
    }
}

/**
 * @param {boolean} enabled
 */
export function set_shared_memory_unified_mode(enabled) {
    wasm.set_shared_memory_unified_mode(enabled);
}

/**
 * Store a font in memory from babelfont JSON.
 *
 * Populates both the canonical serde_json::Value cache and the
 * babelfont::Font cache. Called during font open/bootstrap.
 *
 * # Arguments
 * * `babelfont_json` - JSON string in .babelfont format
 *
 * # Returns
 * * `Result<(), JsValue>` - Success or error
 * @param {string} babelfont_json
 */
export function store_font(babelfont_json) {
    const ptr0 = passStringToWasm0(babelfont_json, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
    const len0 = WASM_VECTOR_LEN;
    const ret = wasm.store_font(ptr0, len0);
    if (ret[1]) {
        throw takeFromExternrefTable0(ret[0]);
    }
}

/**
 * Synchronize worker derived caches after main-thread `DOC_STORE` updated
 * `SHARED_ACTIVE_FONT` in unified 1-copy shared-memory mode.
 * Leaves `FONT_CACHE`, `Y_DOC`, `GLYPH_DOCS`, and `DORMANT_GLYPH_STATES` empty.
 *
 * CW-5: When `!meta_changed` and only specific `changed_glyphs` changed,
 * patches `SUBSET_FONT_CACHE` in place and preserves `LAST_COMPILED_TTF_CACHE`
 * on off-subset edits (and keeps `SUBSET_FONT_CACHE` warm for in-subset edits
 * while invalidating `LAST_COMPILED_TTF_CACHE` so the post-commit compile runs
 * full `fontc`, preserving 100% Overlay-to-Full-Compile Point-Identity).
 * @param {string} changed_glyphs_json
 * @param {boolean} meta_changed
 * @returns {string}
 */
export function sync_shared_font_on_worker(changed_glyphs_json, meta_changed) {
    let deferred3_0;
    let deferred3_1;
    try {
        const ptr0 = passStringToWasm0(changed_glyphs_json, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.sync_shared_font_on_worker(ptr0, len0, meta_changed);
        var ptr2 = ret[0];
        var len2 = ret[1];
        if (ret[3]) {
            ptr2 = 0; len2 = 0;
            throw takeFromExternrefTable0(ret[2]);
        }
        deferred3_0 = ptr2;
        deferred3_1 = len2;
        return getStringFromWasm0(ptr2, len2);
    } finally {
        wasm.__wbindgen_free(deferred3_0, deferred3_1, 1);
    }
}

/**
 * The glyphs that changed `.glif` files of a UFO belong to, with every
 * `.glif` file of each glyph across layers.
 *
 * `layout_entries_json` is the UFO's `layercontents.plist` and
 * `contents.plist` files by path, `paths_json` the changed paths relative to
 * the UFO. Returns `{ "glyphs": { name: [path] }, "unknown": [path] }`, where
 * `unknown` lists paths that are not a known glyph's file.
 * @param {string} layout_entries_json
 * @param {string} paths_json
 * @returns {string}
 */
export function ufo_glyph_files_for_paths(layout_entries_json, paths_json) {
    let deferred4_0;
    let deferred4_1;
    try {
        const ptr0 = passStringToWasm0(layout_entries_json, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        const ptr1 = passStringToWasm0(paths_json, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len1 = WASM_VECTOR_LEN;
        const ret = wasm.ufo_glyph_files_for_paths(ptr0, len0, ptr1, len1);
        var ptr3 = ret[0];
        var len3 = ret[1];
        if (ret[3]) {
            ptr3 = 0; len3 = 0;
            throw takeFromExternrefTable0(ret[2]);
        }
        deferred4_0 = ptr3;
        deferred4_1 = len3;
        return getStringFromWasm0(ptr3, len3);
    } finally {
        wasm.__wbindgen_free(deferred4_0, deferred4_1, 1);
    }
}

/**
 * Drop unloaded `glyph:<id>` shards from the worker's Y.Doc store and caches
 * when JS sparse residency unloads clean or deleted glyph documents.
 * Returns the number of glyph shards that were present and removed.
 * @param {string} document_ids_json
 * @returns {number}
 */
export function unload_ydoc_documents(document_ids_json) {
    const ptr0 = passStringToWasm0(document_ids_json, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
    const len0 = WASM_VECTOR_LEN;
    const ret = wasm.unload_ydoc_documents(ptr0, len0);
    if (ret[2]) {
        throw takeFromExternrefTable0(ret[1]);
    }
    return ret[0] >>> 0;
}

/**
 * @param {any} options
 */
export function validate_feature_source_with_full_filter_pipeline(options) {
    const ret = wasm.validate_feature_source_with_full_filter_pipeline(options);
    if (ret[1]) {
        throw takeFromExternrefTable0(ret[0]);
    }
}

/**
 * Get version information
 * @returns {string}
 */
export function version() {
    let deferred1_0;
    let deferred1_1;
    try {
        const ret = wasm.version();
        deferred1_0 = ret[0];
        deferred1_1 = ret[1];
        return getStringFromWasm0(ret[0], ret[1]);
    } finally {
        wasm.__wbindgen_free(deferred1_0, deferred1_1, 1);
    }
}

/**
 * @param {string} drawing_json
 * @param {string | null | undefined} base_json
 * @param {string} drawing_id
 * @param {boolean} preserve_omitted
 * @param {boolean} include_old
 * @returns {string | undefined}
 */
export function ydoc_build_drawing_diff_delta(drawing_json, base_json, drawing_id, preserve_omitted, include_old) {
    const ptr0 = passStringToWasm0(drawing_json, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
    const len0 = WASM_VECTOR_LEN;
    var ptr1 = isLikeNone(base_json) ? 0 : passStringToWasm0(base_json, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
    var len1 = WASM_VECTOR_LEN;
    const ptr2 = passStringToWasm0(drawing_id, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
    const len2 = WASM_VECTOR_LEN;
    const ret = wasm.ydoc_build_drawing_diff_delta(ptr0, len0, ptr1, len1, ptr2, len2, preserve_omitted, include_old);
    if (ret[3]) {
        throw takeFromExternrefTable0(ret[2]);
    }
    let v4;
    if (ret[0] !== 0) {
        v4 = getStringFromWasm0(ret[0], ret[1]).slice();
        wasm.__wbindgen_free(ret[0], ret[1] * 1, 1);
    }
    return v4;
}

/**
 * Decode a compact `GeometryTopology` string back to JSON using
 * `counterpunch_core::drawing_geometry`.
 * @param {string} raw
 * @returns {string}
 */
export function ydoc_decode_geometry_topology(raw) {
    let deferred3_0;
    let deferred3_1;
    try {
        const ptr0 = passStringToWasm0(raw, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.ydoc_decode_geometry_topology(ptr0, len0);
        var ptr2 = ret[0];
        var len2 = ret[1];
        if (ret[3]) {
            ptr2 = 0; len2 = 0;
            throw takeFromExternrefTable0(ret[2]);
        }
        deferred3_0 = ptr2;
        deferred3_1 = len2;
        return getStringFromWasm0(ptr2, len2);
    } finally {
        wasm.__wbindgen_free(deferred3_0, deferred3_1, 1);
    }
}

/**
 * @param {string} drawing_json
 * @returns {string}
 */
export function ydoc_drawing_to_prelim_json(drawing_json) {
    let deferred3_0;
    let deferred3_1;
    try {
        const ptr0 = passStringToWasm0(drawing_json, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.ydoc_drawing_to_prelim_json(ptr0, len0);
        var ptr2 = ret[0];
        var len2 = ret[1];
        if (ret[3]) {
            ptr2 = 0; len2 = 0;
            throw takeFromExternrefTable0(ret[2]);
        }
        deferred3_0 = ptr2;
        deferred3_1 = len2;
        return getStringFromWasm0(ptr2, len2);
    } finally {
        wasm.__wbindgen_free(deferred3_0, deferred3_1, 1);
    }
}

/**
 * Encode a `GeometryTopology` JSON string into its canonical compact string
 * representation using `counterpunch_core::drawing_geometry`.
 * @param {string} topology_json
 * @returns {string}
 */
export function ydoc_encode_geometry_topology(topology_json) {
    let deferred3_0;
    let deferred3_1;
    try {
        const ptr0 = passStringToWasm0(topology_json, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.ydoc_encode_geometry_topology(ptr0, len0);
        var ptr2 = ret[0];
        var len2 = ret[1];
        if (ret[3]) {
            ptr2 = 0; len2 = 0;
            throw takeFromExternrefTable0(ret[2]);
        }
        deferred3_0 = ptr2;
        deferred3_1 = len2;
        return getStringFromWasm0(ptr2, len2);
    } finally {
        wasm.__wbindgen_free(deferred3_0, deferred3_1, 1);
    }
}

/**
 * Batch-hydrate local sparse glyphs directly in Rust:
 * 1. Encodes each glyph into a Counterpunch-compliant Yjs v1 shard via `yrs`
 *    (stamping stable node/shape/anchor/guide IDs in place).
 * 2. Upserts each hydrated glyph directly into `DOC_STORE[handle]` in O(1)
 *    (zero JS `_patchGlyphFromYDoc` round-trips, zero JS `Y.Doc` allocations).
 * 3. Returns packed `[count: u32 LE, (idLen: u32 LE, idUtf8, bytesLen: u32 LE, bytes)...]`.
 * @param {number} handle
 * @param {string} items_json
 * @param {number} client_id_base
 * @returns {Uint8Array}
 */
export function ydoc_hydrate_local_glyphs_batch(handle, items_json, client_id_base) {
    const ptr0 = passStringToWasm0(items_json, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
    const len0 = WASM_VECTOR_LEN;
    const ret = wasm.ydoc_hydrate_local_glyphs_batch(handle, ptr0, len0, client_id_base);
    if (ret[3]) {
        throw takeFromExternrefTable0(ret[2]);
    }
    var v2 = getArrayU8FromWasm0(ret[0], ret[1]).slice();
    wasm.__wbindgen_free(ret[0], ret[1] * 1, 1);
    return v2;
}

/**
 * Lock-free shared-memory hydration: reads requested glyphs directly from the
 * worker's `SHARED_WORKER_FONT` (`ArcSwapOption<babelfont::Font>`) on the main
 * thread, encodes each to Counterpunch Yjs v1 shard bytes via `yrs`, upserts
 * into `DOC_STORE[handle]`, and returns packed `{ glyphId, bytes }`.
 * Returns an empty `Vec` if `SHARED_WORKER_FONT` is not populated.
 * @param {number} handle
 * @param {string} pairs_json
 * @param {number} client_id_base
 * @returns {Uint8Array}
 */
export function ydoc_hydrate_local_glyphs_from_shared_worker(handle, pairs_json, client_id_base) {
    const ptr0 = passStringToWasm0(pairs_json, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
    const len0 = WASM_VECTOR_LEN;
    const ret = wasm.ydoc_hydrate_local_glyphs_from_shared_worker(handle, ptr0, len0, client_id_base);
    if (ret[3]) {
        throw takeFromExternrefTable0(ret[2]);
    }
    var v2 = getArrayU8FromWasm0(ret[0], ret[1]).slice();
    wasm.__wbindgen_free(ret[0], ret[1] * 1, 1);
    return v2;
}

/**
 * Reconstruct flat Babelfont `shapes` JSON from `(topology, positions, shapeData)`.
 * @param {string} topology_json
 * @param {string} positions_json
 * @param {string} shape_data_json
 * @returns {string}
 */
export function ydoc_reconstruct_shapes_from_geometry(topology_json, positions_json, shape_data_json) {
    let deferred5_0;
    let deferred5_1;
    try {
        const ptr0 = passStringToWasm0(topology_json, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        const ptr1 = passStringToWasm0(positions_json, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len1 = WASM_VECTOR_LEN;
        const ptr2 = passStringToWasm0(shape_data_json, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len2 = WASM_VECTOR_LEN;
        const ret = wasm.ydoc_reconstruct_shapes_from_geometry(ptr0, len0, ptr1, len1, ptr2, len2);
        var ptr4 = ret[0];
        var len4 = ret[1];
        if (ret[3]) {
            ptr4 = 0; len4 = 0;
            throw takeFromExternrefTable0(ret[2]);
        }
        deferred5_0 = ptr4;
        deferred5_1 = len4;
        return getStringFromWasm0(ptr4, len4);
    } finally {
        wasm.__wbindgen_free(deferred5_0, deferred5_1, 1);
    }
}

/**
 * Split flat Babelfont `shapes` JSON into `{ topology, positions, shapeData }`
 * using `counterpunch_core::drawing_geometry::split_shapes_for_ydoc`.
 * @param {string} shapes_json
 * @returns {string}
 */
export function ydoc_split_shapes_for_ydoc(shapes_json) {
    let deferred3_0;
    let deferred3_1;
    try {
        const ptr0 = passStringToWasm0(shapes_json, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.ydoc_split_shapes_for_ydoc(ptr0, len0);
        var ptr2 = ret[0];
        var len2 = ret[1];
        if (ret[3]) {
            ptr2 = 0; len2 = 0;
            throw takeFromExternrefTable0(ret[2]);
        }
        deferred3_0 = ptr2;
        deferred3_1 = len2;
        return getStringFromWasm0(ptr2, len2);
    } finally {
        wasm.__wbindgen_free(deferred3_0, deferred3_1, 1);
    }
}

/**
 * @param {string} value_json
 * @returns {string}
 */
export function ydoc_value_to_prelim_json(value_json) {
    let deferred3_0;
    let deferred3_1;
    try {
        const ptr0 = passStringToWasm0(value_json, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.ydoc_value_to_prelim_json(ptr0, len0);
        var ptr2 = ret[0];
        var len2 = ret[1];
        if (ret[3]) {
            ptr2 = 0; len2 = 0;
            throw takeFromExternrefTable0(ret[2]);
        }
        deferred3_0 = ptr2;
        deferred3_1 = len2;
        return getStringFromWasm0(ptr2, len2);
    } finally {
        wasm.__wbindgen_free(deferred3_0, deferred3_1, 1);
    }
}

/**
 * @param {Uint8Array} update
 * @param {string} document_id
 */
export function yjs_assert_complete_glyph_state(update, document_id) {
    const ptr0 = passArray8ToWasm0(update, wasm.__wbindgen_malloc);
    const len0 = WASM_VECTOR_LEN;
    const ptr1 = passStringToWasm0(document_id, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
    const len1 = WASM_VECTOR_LEN;
    const ret = wasm.yjs_assert_complete_glyph_state(ptr0, len0, ptr1, len1);
    if (ret[1]) {
        throw takeFromExternrefTable0(ret[0]);
    }
}

/**
 * @param {Uint8Array} bytes
 * @param {string} document_id
 */
export function yjs_assert_encodable_state(bytes, document_id) {
    const ptr0 = passArray8ToWasm0(bytes, wasm.__wbindgen_malloc);
    const len0 = WASM_VECTOR_LEN;
    const ptr1 = passStringToWasm0(document_id, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
    const len1 = WASM_VECTOR_LEN;
    const ret = wasm.yjs_assert_encodable_state(ptr0, len0, ptr1, len1);
    if (ret[1]) {
        throw takeFromExternrefTable0(ret[0]);
    }
}

export function yjs_clear_all_broken_documents() {
    wasm.yjs_clear_all_broken_documents();
}

/**
 * @param {string} document_id
 */
export function yjs_clear_broken_document(document_id) {
    const ptr0 = passStringToWasm0(document_id, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
    const len0 = WASM_VECTOR_LEN;
    wasm.yjs_clear_broken_document(ptr0, len0);
}

/**
 * @param {Uint8Array} update
 * @returns {number}
 */
export function yjs_count_encoded_structs(update) {
    const ptr0 = passArray8ToWasm0(update, wasm.__wbindgen_malloc);
    const len0 = WASM_VECTOR_LEN;
    const ret = wasm.yjs_count_encoded_structs(ptr0, len0);
    if (ret[2]) {
        throw takeFromExternrefTable0(ret[1]);
    }
    return ret[0] >>> 0;
}

/**
 * @param {Uint8Array} sv_bytes
 * @returns {string}
 */
export function yjs_decode_state_vector_json(sv_bytes) {
    let deferred3_0;
    let deferred3_1;
    try {
        const ptr0 = passArray8ToWasm0(sv_bytes, wasm.__wbindgen_malloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.yjs_decode_state_vector_json(ptr0, len0);
        var ptr2 = ret[0];
        var len2 = ret[1];
        if (ret[3]) {
            ptr2 = 0; len2 = 0;
            throw takeFromExternrefTable0(ret[2]);
        }
        deferred3_0 = ptr2;
        deferred3_1 = len2;
        return getStringFromWasm0(ptr2, len2);
    } finally {
        wasm.__wbindgen_free(deferred3_0, deferred3_1, 1);
    }
}

/**
 * @param {Uint8Array} update
 * @param {Uint8Array} state_vector
 * @returns {Uint8Array}
 */
export function yjs_diff_update(update, state_vector) {
    const ptr0 = passArray8ToWasm0(update, wasm.__wbindgen_malloc);
    const len0 = WASM_VECTOR_LEN;
    const ptr1 = passArray8ToWasm0(state_vector, wasm.__wbindgen_malloc);
    const len1 = WASM_VECTOR_LEN;
    const ret = wasm.yjs_diff_update(ptr0, len0, ptr1, len1);
    if (ret[3]) {
        throw takeFromExternrefTable0(ret[2]);
    }
    var v3 = getArrayU8FromWasm0(ret[0], ret[1]).slice();
    wasm.__wbindgen_free(ret[0], ret[1] * 1, 1);
    return v3;
}

/**
 * @returns {Uint8Array}
 */
export function yjs_empty_doc_state() {
    const ret = wasm.yjs_empty_doc_state();
    var v1 = getArrayU8FromWasm0(ret[0], ret[1]).slice();
    wasm.__wbindgen_free(ret[0], ret[1] * 1, 1);
    return v1;
}

/**
 * @param {Uint8Array} update
 * @returns {Uint8Array}
 */
export function yjs_encode_state_vector_from_update(update) {
    const ptr0 = passArray8ToWasm0(update, wasm.__wbindgen_malloc);
    const len0 = WASM_VECTOR_LEN;
    const ret = wasm.yjs_encode_state_vector_from_update(ptr0, len0);
    if (ret[3]) {
        throw takeFromExternrefTable0(ret[2]);
    }
    var v2 = getArrayU8FromWasm0(ret[0], ret[1]).slice();
    wasm.__wbindgen_free(ret[0], ret[1] * 1, 1);
    return v2;
}

/**
 * @param {Uint8Array} update
 * @returns {Uint8Array}
 */
export function yjs_ensure_core_has_glyphs_map(update) {
    const ptr0 = passArray8ToWasm0(update, wasm.__wbindgen_malloc);
    const len0 = WASM_VECTOR_LEN;
    const ret = wasm.yjs_ensure_core_has_glyphs_map(ptr0, len0);
    if (ret[3]) {
        throw takeFromExternrefTable0(ret[2]);
    }
    var v2 = getArrayU8FromWasm0(ret[0], ret[1]).slice();
    wasm.__wbindgen_free(ret[0], ret[1] * 1, 1);
    return v2;
}

/**
 * @param {Uint8Array} update
 * @param {string} map_name
 * @param {string} key_name
 * @returns {string}
 */
export function yjs_extract_root_map_string_values_json(update, map_name, key_name) {
    let deferred5_0;
    let deferred5_1;
    try {
        const ptr0 = passArray8ToWasm0(update, wasm.__wbindgen_malloc);
        const len0 = WASM_VECTOR_LEN;
        const ptr1 = passStringToWasm0(map_name, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len1 = WASM_VECTOR_LEN;
        const ptr2 = passStringToWasm0(key_name, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len2 = WASM_VECTOR_LEN;
        const ret = wasm.yjs_extract_root_map_string_values_json(ptr0, len0, ptr1, len1, ptr2, len2);
        var ptr4 = ret[0];
        var len4 = ret[1];
        if (ret[3]) {
            ptr4 = 0; len4 = 0;
            throw takeFromExternrefTable0(ret[2]);
        }
        deferred5_0 = ptr4;
        deferred5_1 = len4;
        return getStringFromWasm0(ptr4, len4);
    } finally {
        wasm.__wbindgen_free(deferred5_0, deferred5_1, 1);
    }
}

/**
 * @param {Uint8Array} update
 * @returns {string}
 */
export function yjs_inspect_update_json(update) {
    let deferred3_0;
    let deferred3_1;
    try {
        const ptr0 = passArray8ToWasm0(update, wasm.__wbindgen_malloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.yjs_inspect_update_json(ptr0, len0);
        var ptr2 = ret[0];
        var len2 = ret[1];
        if (ret[3]) {
            ptr2 = 0; len2 = 0;
            throw takeFromExternrefTable0(ret[2]);
        }
        deferred3_0 = ptr2;
        deferred3_1 = len2;
        return getStringFromWasm0(ptr2, len2);
    } finally {
        wasm.__wbindgen_free(deferred3_0, deferred3_1, 1);
    }
}

/**
 * @param {Uint8Array} update
 * @param {string} document_id
 * @returns {boolean}
 */
export function yjs_is_complete_document_state(update, document_id) {
    const ptr0 = passArray8ToWasm0(update, wasm.__wbindgen_malloc);
    const len0 = WASM_VECTOR_LEN;
    const ptr1 = passStringToWasm0(document_id, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
    const len1 = WASM_VECTOR_LEN;
    const ret = wasm.yjs_is_complete_document_state(ptr0, len0, ptr1, len1);
    return ret !== 0;
}

/**
 * @returns {string}
 */
export function yjs_list_broken_documents_json() {
    let deferred1_0;
    let deferred1_1;
    try {
        const ret = wasm.yjs_list_broken_documents_json();
        deferred1_0 = ret[0];
        deferred1_1 = ret[1];
        return getStringFromWasm0(ret[0], ret[1]);
    } finally {
        wasm.__wbindgen_free(deferred1_0, deferred1_1, 1);
    }
}

/**
 * @param {Array<any>} updates
 * @returns {Uint8Array}
 */
export function yjs_merge_updates(updates) {
    const ret = wasm.yjs_merge_updates(updates);
    if (ret[3]) {
        throw takeFromExternrefTable0(ret[2]);
    }
    var v1 = getArrayU8FromWasm0(ret[0], ret[1]).slice();
    wasm.__wbindgen_free(ret[0], ret[1] * 1, 1);
    return v1;
}

/**
 * @param {Uint8Array} update
 * @param {number} target_bytes
 * @param {number} max_bytes
 * @returns {any}
 */
export function yjs_split_update(update, target_bytes, max_bytes) {
    const ptr0 = passArray8ToWasm0(update, wasm.__wbindgen_malloc);
    const len0 = WASM_VECTOR_LEN;
    const ret = wasm.yjs_split_update(ptr0, len0, target_bytes, max_bytes);
    return ret;
}

/**
 * @param {number} handle
 * @param {number} arr_id
 * @param {number} index
 * @param {number} len
 */
export function yrs_array_delete(handle, arr_id, index, len) {
    const ret = wasm.yrs_array_delete(handle, arr_id, index, len);
    if (ret[1]) {
        throw takeFromExternrefTable0(ret[0]);
    }
}

/**
 * Diff a `YrsArray` in place against a JSON array using LCS (`counterpunch_core::ydoc_write::diff_json_array`).
 * @param {number} handle
 * @param {number} array_id
 * @param {string} items_json
 */
export function yrs_array_diff_json(handle, array_id, items_json) {
    const ptr0 = passStringToWasm0(items_json, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
    const len0 = WASM_VECTOR_LEN;
    const ret = wasm.yrs_array_diff_json(handle, array_id, ptr0, len0);
    if (ret[1]) {
        throw takeFromExternrefTable0(ret[0]);
    }
}

/**
 * Read a `YrsArray` using canonical `fromYType` semantics (`counterpunch_core::ydoc_read::from_yval`).
 * @param {number} handle
 * @param {number} array_id
 * @returns {string}
 */
export function yrs_array_from_ytype(handle, array_id) {
    let deferred2_0;
    let deferred2_1;
    try {
        const ret = wasm.yrs_array_from_ytype(handle, array_id);
        var ptr1 = ret[0];
        var len1 = ret[1];
        if (ret[3]) {
            ptr1 = 0; len1 = 0;
            throw takeFromExternrefTable0(ret[2]);
        }
        deferred2_0 = ptr1;
        deferred2_1 = len1;
        return getStringFromWasm0(ptr1, len1);
    } finally {
        wasm.__wbindgen_free(deferred2_0, deferred2_1, 1);
    }
}

/**
 * @param {number} handle
 * @param {number} arr_id
 * @param {number} index
 * @returns {any}
 */
export function yrs_array_get(handle, arr_id, index) {
    const ret = wasm.yrs_array_get(handle, arr_id, index);
    if (ret[2]) {
        throw takeFromExternrefTable0(ret[1]);
    }
    return takeFromExternrefTable0(ret[0]);
}

/**
 * @param {number} handle
 * @param {number} arr_id
 * @param {number} index
 * @returns {number}
 */
export function yrs_array_insert_new_array(handle, arr_id, index) {
    const ret = wasm.yrs_array_insert_new_array(handle, arr_id, index);
    if (ret[2]) {
        throw takeFromExternrefTable0(ret[1]);
    }
    return ret[0] >>> 0;
}

/**
 * @param {number} handle
 * @param {number} arr_id
 * @param {number} index
 * @returns {number}
 */
export function yrs_array_insert_new_map(handle, arr_id, index) {
    const ret = wasm.yrs_array_insert_new_map(handle, arr_id, index);
    if (ret[2]) {
        throw takeFromExternrefTable0(ret[1]);
    }
    return ret[0] >>> 0;
}

/**
 * @param {number} handle
 * @param {number} arr_id
 * @param {number} index
 * @param {string} initial
 * @returns {number}
 */
export function yrs_array_insert_new_text(handle, arr_id, index, initial) {
    const ptr0 = passStringToWasm0(initial, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
    const len0 = WASM_VECTOR_LEN;
    const ret = wasm.yrs_array_insert_new_text(handle, arr_id, index, ptr0, len0);
    if (ret[2]) {
        throw takeFromExternrefTable0(ret[1]);
    }
    return ret[0] >>> 0;
}

/**
 * @param {number} handle
 * @param {number} arr_id
 * @param {number} index
 * @param {any} value
 */
export function yrs_array_insert_primitive(handle, arr_id, index, value) {
    const ret = wasm.yrs_array_insert_primitive(handle, arr_id, index, value);
    if (ret[1]) {
        throw takeFromExternrefTable0(ret[0]);
    }
}

/**
 * @param {number} handle
 * @param {number} arr_id
 * @returns {number}
 */
export function yrs_array_len(handle, arr_id) {
    const ret = wasm.yrs_array_len(handle, arr_id);
    if (ret[2]) {
        throw takeFromExternrefTable0(ret[1]);
    }
    return ret[0] >>> 0;
}

/**
 * @param {number} handle
 * @param {Uint8Array} update
 */
export function yrs_doc_apply_update_v1(handle, update) {
    const ptr0 = passArray8ToWasm0(update, wasm.__wbindgen_malloc);
    const len0 = WASM_VECTOR_LEN;
    const ret = wasm.yrs_doc_apply_update_v1(handle, ptr0, len0);
    if (ret[1]) {
        throw takeFromExternrefTable0(ret[0]);
    }
}

/**
 * @param {number} handle
 * @param {Uint8Array} update
 * @param {string} document_id
 */
export function yrs_doc_apply_update_with_integrity(handle, update, document_id) {
    const ptr0 = passArray8ToWasm0(update, wasm.__wbindgen_malloc);
    const len0 = WASM_VECTOR_LEN;
    const ptr1 = passStringToWasm0(document_id, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
    const len1 = WASM_VECTOR_LEN;
    const ret = wasm.yrs_doc_apply_update_with_integrity(handle, ptr0, len0, ptr1, len1);
    if (ret[1]) {
        throw takeFromExternrefTable0(ret[0]);
    }
}

/**
 * @param {number} handle
 * @param {string} document_id
 */
export function yrs_doc_assert_encodable(handle, document_id) {
    const ptr0 = passStringToWasm0(document_id, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
    const len0 = WASM_VECTOR_LEN;
    const ret = wasm.yrs_doc_assert_encodable(handle, ptr0, len0);
    if (ret[1]) {
        throw takeFromExternrefTable0(ret[0]);
    }
}

/**
 * @param {number} handle
 */
export function yrs_doc_begin_txn(handle) {
    const ret = wasm.yrs_doc_begin_txn(handle);
    if (ret[1]) {
        throw takeFromExternrefTable0(ret[0]);
    }
}

/**
 * @param {number} handle
 * @param {Uint8Array} update
 * @param {string} document_id
 * @returns {string}
 */
export function yrs_doc_classify_unsent_row_json(handle, update, document_id) {
    let deferred4_0;
    let deferred4_1;
    try {
        const ptr0 = passArray8ToWasm0(update, wasm.__wbindgen_malloc);
        const len0 = WASM_VECTOR_LEN;
        const ptr1 = passStringToWasm0(document_id, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len1 = WASM_VECTOR_LEN;
        const ret = wasm.yrs_doc_classify_unsent_row_json(handle, ptr0, len0, ptr1, len1);
        var ptr3 = ret[0];
        var len3 = ret[1];
        if (ret[3]) {
            ptr3 = 0; len3 = 0;
            throw takeFromExternrefTable0(ret[2]);
        }
        deferred4_0 = ptr3;
        deferred4_1 = len3;
        return getStringFromWasm0(ptr3, len3);
    } finally {
        wasm.__wbindgen_free(deferred4_0, deferred4_1, 1);
    }
}

/**
 * @param {number} handle
 * @returns {number}
 */
export function yrs_doc_client_id(handle) {
    const ret = wasm.yrs_doc_client_id(handle);
    if (ret[2]) {
        throw takeFromExternrefTable0(ret[1]);
    }
    return ret[0];
}

/**
 * @param {number | null | undefined} client_id
 * @param {boolean} skip_gc
 * @returns {number}
 */
export function yrs_doc_create(client_id, skip_gc) {
    const ret = wasm.yrs_doc_create(!isLikeNone(client_id), isLikeNone(client_id) ? 0 : client_id, skip_gc);
    return ret >>> 0;
}

/**
 * @param {number} handle
 * @returns {boolean}
 */
export function yrs_doc_destroy(handle) {
    const ret = wasm.yrs_doc_destroy(handle);
    return ret !== 0;
}

/**
 * @param {number} handle
 * @param {Uint8Array} state_vector
 * @returns {Uint8Array}
 */
export function yrs_doc_encode_diff_v1(handle, state_vector) {
    const ptr0 = passArray8ToWasm0(state_vector, wasm.__wbindgen_malloc);
    const len0 = WASM_VECTOR_LEN;
    const ret = wasm.yrs_doc_encode_diff_v1(handle, ptr0, len0);
    if (ret[3]) {
        throw takeFromExternrefTable0(ret[2]);
    }
    var v2 = getArrayU8FromWasm0(ret[0], ret[1]).slice();
    wasm.__wbindgen_free(ret[0], ret[1] * 1, 1);
    return v2;
}

/**
 * @param {number} handle
 * @returns {Uint8Array}
 */
export function yrs_doc_encode_snapshot_v1(handle) {
    const ret = wasm.yrs_doc_encode_snapshot_v1(handle);
    if (ret[3]) {
        throw takeFromExternrefTable0(ret[2]);
    }
    var v1 = getArrayU8FromWasm0(ret[0], ret[1]).slice();
    wasm.__wbindgen_free(ret[0], ret[1] * 1, 1);
    return v1;
}

/**
 * @param {number} handle
 * @returns {Uint8Array}
 */
export function yrs_doc_encode_state_v1(handle) {
    const ret = wasm.yrs_doc_encode_state_v1(handle);
    if (ret[3]) {
        throw takeFromExternrefTable0(ret[2]);
    }
    var v1 = getArrayU8FromWasm0(ret[0], ret[1]).slice();
    wasm.__wbindgen_free(ret[0], ret[1] * 1, 1);
    return v1;
}

/**
 * @param {number} handle
 * @returns {Uint8Array}
 */
export function yrs_doc_encode_state_vector_v1(handle) {
    const ret = wasm.yrs_doc_encode_state_vector_v1(handle);
    if (ret[3]) {
        throw takeFromExternrefTable0(ret[2]);
    }
    var v1 = getArrayU8FromWasm0(ret[0], ret[1]).slice();
    wasm.__wbindgen_free(ret[0], ret[1] * 1, 1);
    return v1;
}

/**
 * @param {number} handle
 * @returns {Uint8Array}
 */
export function yrs_doc_end_txn(handle) {
    const ret = wasm.yrs_doc_end_txn(handle);
    if (ret[3]) {
        throw takeFromExternrefTable0(ret[2]);
    }
    var v1 = getArrayU8FromWasm0(ret[0], ret[1]).slice();
    wasm.__wbindgen_free(ret[0], ret[1] * 1, 1);
    return v1;
}

/**
 * @param {number} handle
 * @param {string} name
 * @returns {number}
 */
export function yrs_doc_get_array_ref(handle, name) {
    const ptr0 = passStringToWasm0(name, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
    const len0 = WASM_VECTOR_LEN;
    const ret = wasm.yrs_doc_get_array_ref(handle, ptr0, len0);
    if (ret[2]) {
        throw takeFromExternrefTable0(ret[1]);
    }
    return ret[0] >>> 0;
}

/**
 * @param {number} handle
 * @param {string} name
 * @returns {number}
 */
export function yrs_doc_get_map_ref(handle, name) {
    const ptr0 = passStringToWasm0(name, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
    const len0 = WASM_VECTOR_LEN;
    const ret = wasm.yrs_doc_get_map_ref(handle, ptr0, len0);
    if (ret[2]) {
        throw takeFromExternrefTable0(ret[1]);
    }
    return ret[0] >>> 0;
}

/**
 * @param {number} handle
 * @param {number} client_id
 * @returns {number}
 */
export function yrs_doc_get_state_clock(handle, client_id) {
    const ret = wasm.yrs_doc_get_state_clock(handle, client_id);
    if (ret[2]) {
        throw takeFromExternrefTable0(ret[1]);
    }
    return ret[0] >>> 0;
}

/**
 * @param {number} handle
 * @param {string} name
 * @returns {number}
 */
export function yrs_doc_get_text_ref(handle, name) {
    const ptr0 = passStringToWasm0(name, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
    const len0 = WASM_VECTOR_LEN;
    const ret = wasm.yrs_doc_get_text_ref(handle, ptr0, len0);
    if (ret[2]) {
        throw takeFromExternrefTable0(ret[1]);
    }
    return ret[0] >>> 0;
}

/**
 * @param {number} handle
 * @param {string} root_map_name
 * @param {string} key
 * @returns {boolean}
 */
export function yrs_doc_has_deleted_map_key(handle, root_map_name, key) {
    const ptr0 = passStringToWasm0(root_map_name, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
    const len0 = WASM_VECTOR_LEN;
    const ptr1 = passStringToWasm0(key, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
    const len1 = WASM_VECTOR_LEN;
    const ret = wasm.yrs_doc_has_deleted_map_key(handle, ptr0, len0, ptr1, len1);
    if (ret[2]) {
        throw takeFromExternrefTable0(ret[1]);
    }
    return ret[0] !== 0;
}

/**
 * @param {number} handle
 * @returns {boolean}
 */
export function yrs_doc_has_deletions(handle) {
    const ret = wasm.yrs_doc_has_deletions(handle);
    if (ret[2]) {
        throw takeFromExternrefTable0(ret[1]);
    }
    return ret[0] !== 0;
}

/**
 * @param {number} handle
 * @returns {boolean}
 */
export function yrs_doc_has_no_pending_state(handle) {
    const ret = wasm.yrs_doc_has_no_pending_state(handle);
    if (ret[2]) {
        throw takeFromExternrefTable0(ret[1]);
    }
    return ret[0] !== 0;
}

/**
 * @param {number} handle
 * @param {string} root_map_name
 * @param {string} key
 * @param {number} seed_client
 * @param {number} seed_clock
 * @returns {boolean}
 */
export function yrs_doc_is_untouched_seed_entry(handle, root_map_name, key, seed_client, seed_clock) {
    const ptr0 = passStringToWasm0(root_map_name, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
    const len0 = WASM_VECTOR_LEN;
    const ptr1 = passStringToWasm0(key, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
    const len1 = WASM_VECTOR_LEN;
    const ret = wasm.yrs_doc_is_untouched_seed_entry(handle, ptr0, len0, ptr1, len1, seed_client, seed_clock);
    if (ret[2]) {
        throw takeFromExternrefTable0(ret[1]);
    }
    return ret[0] !== 0;
}

/**
 * @param {number} handle
 * @param {Uint8Array} update
 * @returns {boolean}
 */
export function yrs_doc_is_update_noop(handle, update) {
    const ptr0 = passArray8ToWasm0(update, wasm.__wbindgen_malloc);
    const len0 = WASM_VECTOR_LEN;
    const ret = wasm.yrs_doc_is_update_noop(handle, ptr0, len0);
    if (ret[2]) {
        throw takeFromExternrefTable0(ret[1]);
    }
    return ret[0] !== 0;
}

/**
 * @param {number} handle
 * @param {string} root_map_name
 * @param {Uint8Array} snapshot
 * @returns {string}
 */
export function yrs_doc_keys_changed_since_snapshot_json(handle, root_map_name, snapshot) {
    let deferred4_0;
    let deferred4_1;
    try {
        const ptr0 = passStringToWasm0(root_map_name, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        const ptr1 = passArray8ToWasm0(snapshot, wasm.__wbindgen_malloc);
        const len1 = WASM_VECTOR_LEN;
        const ret = wasm.yrs_doc_keys_changed_since_snapshot_json(handle, ptr0, len0, ptr1, len1);
        var ptr3 = ret[0];
        var len3 = ret[1];
        if (ret[3]) {
            ptr3 = 0; len3 = 0;
            throw takeFromExternrefTable0(ret[2]);
        }
        deferred4_0 = ptr3;
        deferred4_1 = len3;
        return getStringFromWasm0(ptr3, len3);
    } finally {
        wasm.__wbindgen_free(deferred4_0, deferred4_1, 1);
    }
}

/**
 * @param {number} handle
 * @returns {number}
 */
export function yrs_doc_struct_count(handle) {
    const ret = wasm.yrs_doc_struct_count(handle);
    if (ret[2]) {
        throw takeFromExternrefTable0(ret[1]);
    }
    return ret[0] >>> 0;
}

/**
 * @param {number} handle
 * @returns {string}
 */
export function yrs_doc_take_last_sync_revisions_json(handle) {
    let deferred2_0;
    let deferred2_1;
    try {
        const ret = wasm.yrs_doc_take_last_sync_revisions_json(handle);
        var ptr1 = ret[0];
        var len1 = ret[1];
        if (ret[3]) {
            ptr1 = 0; len1 = 0;
            throw takeFromExternrefTable0(ret[2]);
        }
        deferred2_0 = ptr1;
        deferred2_1 = len1;
        return getStringFromWasm0(ptr1, len1);
    } finally {
        wasm.__wbindgen_free(deferred2_0, deferred2_1, 1);
    }
}

/**
 * @param {number} handle
 * @param {Uint8Array} update
 * @returns {boolean}
 */
export function yrs_doc_unsent_row_is_integrated(handle, update) {
    const ptr0 = passArray8ToWasm0(update, wasm.__wbindgen_malloc);
    const len0 = WASM_VECTOR_LEN;
    const ret = wasm.yrs_doc_unsent_row_is_integrated(handle, ptr0, len0);
    if (ret[2]) {
        throw takeFromExternrefTable0(ret[1]);
    }
    return ret[0] !== 0;
}

/**
 * Read a `font` root `YrsMap` back into full Babelfont Font JSON (`yDocToJson`).
 * @param {number} handle
 * @param {number} font_map_id
 * @returns {string}
 */
export function yrs_font_map_to_json(handle, font_map_id) {
    let deferred2_0;
    let deferred2_1;
    try {
        const ret = wasm.yrs_font_map_to_json(handle, font_map_id);
        var ptr1 = ret[0];
        var len1 = ret[1];
        if (ret[3]) {
            ptr1 = 0; len1 = 0;
            throw takeFromExternrefTable0(ret[2]);
        }
        deferred2_0 = ptr1;
        deferred2_1 = len1;
        return getStringFromWasm0(ptr1, len1);
    } finally {
        wasm.__wbindgen_free(deferred2_0, deferred2_1, 1);
    }
}

/**
 * @param {number} handle
 * @param {number} map_id
 * @param {string} glyph_name
 * @param {string} drawing_id
 * @param {string} data_json
 * @returns {string}
 */
export function yrs_map_apply_drawing_delta(handle, map_id, glyph_name, drawing_id, data_json) {
    let deferred5_0;
    let deferred5_1;
    try {
        const ptr0 = passStringToWasm0(glyph_name, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        const ptr1 = passStringToWasm0(drawing_id, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len1 = WASM_VECTOR_LEN;
        const ptr2 = passStringToWasm0(data_json, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len2 = WASM_VECTOR_LEN;
        const ret = wasm.yrs_map_apply_drawing_delta(handle, map_id, ptr0, len0, ptr1, len1, ptr2, len2);
        var ptr4 = ret[0];
        var len4 = ret[1];
        if (ret[3]) {
            ptr4 = 0; len4 = 0;
            throw takeFromExternrefTable0(ret[2]);
        }
        deferred5_0 = ptr4;
        deferred5_1 = len4;
        return getStringFromWasm0(ptr4, len4);
    } finally {
        wasm.__wbindgen_free(deferred5_0, deferred5_1, 1);
    }
}

/**
 * @param {number} handle
 * @param {number} map_id
 * @param {string} array_key
 * @param {string} items_json
 * @returns {string}
 */
export function yrs_map_apply_indexed_array(handle, map_id, array_key, items_json) {
    let deferred4_0;
    let deferred4_1;
    try {
        const ptr0 = passStringToWasm0(array_key, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        const ptr1 = passStringToWasm0(items_json, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len1 = WASM_VECTOR_LEN;
        const ret = wasm.yrs_map_apply_indexed_array(handle, map_id, ptr0, len0, ptr1, len1);
        var ptr3 = ret[0];
        var len3 = ret[1];
        if (ret[3]) {
            ptr3 = 0; len3 = 0;
            throw takeFromExternrefTable0(ret[2]);
        }
        deferred4_0 = ptr3;
        deferred4_1 = len3;
        return getStringFromWasm0(ptr3, len3);
    } finally {
        wasm.__wbindgen_free(deferred4_0, deferred4_1, 1);
    }
}

/**
 * Assert normalized drawing geometry completeness directly on a `YrsMap` inside `YRS_DOC_ARENA`.
 * @param {number} handle
 * @param {number} map_id
 */
export function yrs_map_assert_drawing_geometry_complete(handle, map_id) {
    const ret = wasm.yrs_map_assert_drawing_geometry_complete(handle, map_id);
    if (ret[1]) {
        throw takeFromExternrefTable0(ret[0]);
    }
}

/**
 * @param {number} handle
 * @param {number} map_id
 */
export function yrs_map_clear(handle, map_id) {
    const ret = wasm.yrs_map_clear(handle, map_id);
    if (ret[1]) {
        throw takeFromExternrefTable0(ret[0]);
    }
}

/**
 * @param {number} handle
 * @param {number} map_id
 * @param {string} key
 */
export function yrs_map_delete(handle, map_id, key) {
    const ptr0 = passStringToWasm0(key, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
    const len0 = WASM_VECTOR_LEN;
    const ret = wasm.yrs_map_delete(handle, map_id, ptr0, len0);
    if (ret[1]) {
        throw takeFromExternrefTable0(ret[0]);
    }
}

/**
 * @param {number} handle
 * @param {number} map_id
 * @param {string} path_json
 */
export function yrs_map_delete_path(handle, map_id, path_json) {
    const ptr0 = passStringToWasm0(path_json, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
    const len0 = WASM_VECTOR_LEN;
    const ret = wasm.yrs_map_delete_path(handle, map_id, ptr0, len0);
    if (ret[1]) {
        throw takeFromExternrefTable0(ret[0]);
    }
}

/**
 * Populate a glyph `YrsMap` from Babelfont glyph JSON (`fillGlyphYMap`).
 * @param {number} handle
 * @param {number} map_id
 * @param {string} glyph_json
 */
export function yrs_map_fill_glyph(handle, map_id, glyph_json) {
    const ptr0 = passStringToWasm0(glyph_json, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
    const len0 = WASM_VECTOR_LEN;
    const ret = wasm.yrs_map_fill_glyph(handle, map_id, ptr0, len0);
    if (ret[1]) {
        throw takeFromExternrefTable0(ret[0]);
    }
}

/**
 * Read a drawing `YrsMap` back into flat Babelfont drawing JSON (`fromYDrawing`).
 * @param {number} handle
 * @param {number} map_id
 * @param {string | null} [glyph_name]
 * @returns {string}
 */
export function yrs_map_from_ydrawing(handle, map_id, glyph_name) {
    let deferred3_0;
    let deferred3_1;
    try {
        var ptr0 = isLikeNone(glyph_name) ? 0 : passStringToWasm0(glyph_name, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        var len0 = WASM_VECTOR_LEN;
        const ret = wasm.yrs_map_from_ydrawing(handle, map_id, ptr0, len0);
        var ptr2 = ret[0];
        var len2 = ret[1];
        if (ret[3]) {
            ptr2 = 0; len2 = 0;
            throw takeFromExternrefTable0(ret[2]);
        }
        deferred3_0 = ptr2;
        deferred3_1 = len2;
        return getStringFromWasm0(ptr2, len2);
    } finally {
        wasm.__wbindgen_free(deferred3_0, deferred3_1, 1);
    }
}

/**
 * Read a `YrsMap` using canonical `fromYType` semantics (`counterpunch_core::ydoc_read::from_ymap`).
 * @param {number} handle
 * @param {number} map_id
 * @param {string | null | undefined} parent_sub
 * @param {boolean} is_drawing
 * @param {string | null} [glyph_name]
 * @returns {string}
 */
export function yrs_map_from_ytype(handle, map_id, parent_sub, is_drawing, glyph_name) {
    let deferred4_0;
    let deferred4_1;
    try {
        var ptr0 = isLikeNone(parent_sub) ? 0 : passStringToWasm0(parent_sub, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        var len0 = WASM_VECTOR_LEN;
        var ptr1 = isLikeNone(glyph_name) ? 0 : passStringToWasm0(glyph_name, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        var len1 = WASM_VECTOR_LEN;
        const ret = wasm.yrs_map_from_ytype(handle, map_id, ptr0, len0, is_drawing, ptr1, len1);
        var ptr3 = ret[0];
        var len3 = ret[1];
        if (ret[3]) {
            ptr3 = 0; len3 = 0;
            throw takeFromExternrefTable0(ret[2]);
        }
        deferred4_0 = ptr3;
        deferred4_1 = len3;
        return getStringFromWasm0(ptr3, len3);
    } finally {
        wasm.__wbindgen_free(deferred4_0, deferred4_1, 1);
    }
}

/**
 * @param {number} handle
 * @param {number} map_id
 * @param {string} key
 * @returns {any}
 */
export function yrs_map_get(handle, map_id, key) {
    const ptr0 = passStringToWasm0(key, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
    const len0 = WASM_VECTOR_LEN;
    const ret = wasm.yrs_map_get(handle, map_id, ptr0, len0);
    if (ret[2]) {
        throw takeFromExternrefTable0(ret[1]);
    }
    return takeFromExternrefTable0(ret[0]);
}

/**
 * @param {number} handle
 * @param {number} map_id
 * @param {string} path_json
 * @returns {string}
 */
export function yrs_map_get_path(handle, map_id, path_json) {
    let deferred3_0;
    let deferred3_1;
    try {
        const ptr0 = passStringToWasm0(path_json, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.yrs_map_get_path(handle, map_id, ptr0, len0);
        var ptr2 = ret[0];
        var len2 = ret[1];
        if (ret[3]) {
            ptr2 = 0; len2 = 0;
            throw takeFromExternrefTable0(ret[2]);
        }
        deferred3_0 = ptr2;
        deferred3_1 = len2;
        return getStringFromWasm0(ptr2, len2);
    } finally {
        wasm.__wbindgen_free(deferred3_0, deferred3_1, 1);
    }
}

/**
 * @param {number} handle
 * @param {number} map_id
 * @param {string} key
 * @returns {boolean}
 */
export function yrs_map_has(handle, map_id, key) {
    const ptr0 = passStringToWasm0(key, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
    const len0 = WASM_VECTOR_LEN;
    const ret = wasm.yrs_map_has(handle, map_id, ptr0, len0);
    if (ret[2]) {
        throw takeFromExternrefTable0(ret[1]);
    }
    return ret[0] !== 0;
}

/**
 * @param {number} handle
 * @param {number} map_id
 * @param {string} key
 * @returns {string | undefined}
 */
export function yrs_map_item_id_json(handle, map_id, key) {
    const ptr0 = passStringToWasm0(key, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
    const len0 = WASM_VECTOR_LEN;
    const ret = wasm.yrs_map_item_id_json(handle, map_id, ptr0, len0);
    if (ret[3]) {
        throw takeFromExternrefTable0(ret[2]);
    }
    let v2;
    if (ret[0] !== 0) {
        v2 = getStringFromWasm0(ret[0], ret[1]).slice();
        wasm.__wbindgen_free(ret[0], ret[1] * 1, 1);
    }
    return v2;
}

/**
 * Populate a font-core `YrsMap` from Babelfont Font JSON (`jsonToCoreFontMap`).
 * @param {number} handle
 * @param {number} map_id
 * @param {string} font_json
 */
export function yrs_map_json_to_core_font(handle, map_id, font_json) {
    const ptr0 = passStringToWasm0(font_json, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
    const len0 = WASM_VECTOR_LEN;
    const ret = wasm.yrs_map_json_to_core_font(handle, map_id, ptr0, len0);
    if (ret[1]) {
        throw takeFromExternrefTable0(ret[0]);
    }
}

/**
 * Populate a full `font` `YrsMap` from Babelfont Font JSON (`jsonToYDoc`).
 * @param {number} handle
 * @param {number} map_id
 * @param {string} font_json
 */
export function yrs_map_json_to_ydoc(handle, map_id, font_json) {
    const ptr0 = passStringToWasm0(font_json, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
    const len0 = WASM_VECTOR_LEN;
    const ret = wasm.yrs_map_json_to_ydoc(handle, map_id, ptr0, len0);
    if (ret[1]) {
        throw takeFromExternrefTable0(ret[0]);
    }
}

/**
 * @param {number} handle
 * @param {number} map_id
 * @returns {Array<any>}
 */
export function yrs_map_keys(handle, map_id) {
    const ret = wasm.yrs_map_keys(handle, map_id);
    if (ret[2]) {
        throw takeFromExternrefTable0(ret[1]);
    }
    return takeFromExternrefTable0(ret[0]);
}

/**
 * @param {number} handle
 * @param {number} map_id
 * @param {string} delta_json
 * @returns {string}
 */
export function yrs_map_merge_drawing_delta(handle, map_id, delta_json) {
    let deferred3_0;
    let deferred3_1;
    try {
        const ptr0 = passStringToWasm0(delta_json, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.yrs_map_merge_drawing_delta(handle, map_id, ptr0, len0);
        var ptr2 = ret[0];
        var len2 = ret[1];
        if (ret[3]) {
            ptr2 = 0; len2 = 0;
            throw takeFromExternrefTable0(ret[2]);
        }
        deferred3_0 = ptr2;
        deferred3_1 = len2;
        return getStringFromWasm0(ptr2, len2);
    } finally {
        wasm.__wbindgen_free(deferred3_0, deferred3_1, 1);
    }
}

/**
 * Read normalized drawing geometry directly from a `YrsMap` inside `YRS_DOC_ARENA`.
 * Returns `None` if the map has no `geometryTopology`.
 * @param {number} handle
 * @param {number} map_id
 * @returns {string | undefined}
 */
export function yrs_map_read_drawing_geometry(handle, map_id) {
    const ret = wasm.yrs_map_read_drawing_geometry(handle, map_id);
    if (ret[3]) {
        throw takeFromExternrefTable0(ret[2]);
    }
    let v1;
    if (ret[0] !== 0) {
        v1 = getStringFromWasm0(ret[0], ret[1]).slice();
        wasm.__wbindgen_free(ret[0], ret[1] * 1, 1);
    }
    return v1;
}

/**
 * @param {number} handle
 * @param {number} map_id
 * @param {string} record_json
 */
export function yrs_map_replace_contents(handle, map_id, record_json) {
    const ptr0 = passStringToWasm0(record_json, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
    const len0 = WASM_VECTOR_LEN;
    const ret = wasm.yrs_map_replace_contents(handle, map_id, ptr0, len0);
    if (ret[1]) {
        throw takeFromExternrefTable0(ret[0]);
    }
}

/**
 * Write a `YrsMap` entry by diffing/replacing JSON in place using `counterpunch_core::ydoc_write`.
 * @param {number} handle
 * @param {number} map_id
 * @param {string} key
 * @param {string} value_json
 */
export function yrs_map_replace_json_entry(handle, map_id, key, value_json) {
    const ptr0 = passStringToWasm0(key, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
    const len0 = WASM_VECTOR_LEN;
    const ptr1 = passStringToWasm0(value_json, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
    const len1 = WASM_VECTOR_LEN;
    const ret = wasm.yrs_map_replace_json_entry(handle, map_id, ptr0, len0, ptr1, len1);
    if (ret[1]) {
        throw takeFromExternrefTable0(ret[0]);
    }
}

/**
 * @param {number} handle
 * @param {number} map_id
 * @param {string} key
 * @param {string} value_json
 */
export function yrs_map_set_json(handle, map_id, key, value_json) {
    const ptr0 = passStringToWasm0(key, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
    const len0 = WASM_VECTOR_LEN;
    const ptr1 = passStringToWasm0(value_json, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
    const len1 = WASM_VECTOR_LEN;
    const ret = wasm.yrs_map_set_json(handle, map_id, ptr0, len0, ptr1, len1);
    if (ret[1]) {
        throw takeFromExternrefTable0(ret[0]);
    }
}

/**
 * @param {number} handle
 * @param {number} map_id
 * @param {string} key
 * @returns {number}
 */
export function yrs_map_set_new_array(handle, map_id, key) {
    const ptr0 = passStringToWasm0(key, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
    const len0 = WASM_VECTOR_LEN;
    const ret = wasm.yrs_map_set_new_array(handle, map_id, ptr0, len0);
    if (ret[2]) {
        throw takeFromExternrefTable0(ret[1]);
    }
    return ret[0] >>> 0;
}

/**
 * @param {number} handle
 * @param {number} map_id
 * @param {string} key
 * @returns {number}
 */
export function yrs_map_set_new_map(handle, map_id, key) {
    const ptr0 = passStringToWasm0(key, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
    const len0 = WASM_VECTOR_LEN;
    const ret = wasm.yrs_map_set_new_map(handle, map_id, ptr0, len0);
    if (ret[2]) {
        throw takeFromExternrefTable0(ret[1]);
    }
    return ret[0] >>> 0;
}

/**
 * @param {number} handle
 * @param {number} map_id
 * @param {string} key
 * @param {string} initial
 * @returns {number}
 */
export function yrs_map_set_new_text(handle, map_id, key, initial) {
    const ptr0 = passStringToWasm0(key, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
    const len0 = WASM_VECTOR_LEN;
    const ptr1 = passStringToWasm0(initial, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
    const len1 = WASM_VECTOR_LEN;
    const ret = wasm.yrs_map_set_new_text(handle, map_id, ptr0, len0, ptr1, len1);
    if (ret[2]) {
        throw takeFromExternrefTable0(ret[1]);
    }
    return ret[0] >>> 0;
}

/**
 * @param {number} handle
 * @param {number} map_id
 * @param {string} path_json
 * @param {string} value_json
 * @param {boolean} has_value
 * @param {boolean} insert
 * @returns {string}
 */
export function yrs_map_set_path(handle, map_id, path_json, value_json, has_value, insert) {
    let deferred4_0;
    let deferred4_1;
    try {
        const ptr0 = passStringToWasm0(path_json, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        const ptr1 = passStringToWasm0(value_json, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len1 = WASM_VECTOR_LEN;
        const ret = wasm.yrs_map_set_path(handle, map_id, ptr0, len0, ptr1, len1, has_value, insert);
        var ptr3 = ret[0];
        var len3 = ret[1];
        if (ret[3]) {
            ptr3 = 0; len3 = 0;
            throw takeFromExternrefTable0(ret[2]);
        }
        deferred4_0 = ptr3;
        deferred4_1 = len3;
        return getStringFromWasm0(ptr3, len3);
    } finally {
        wasm.__wbindgen_free(deferred4_0, deferred4_1, 1);
    }
}

/**
 * @param {number} handle
 * @param {number} map_id
 * @param {string} key
 * @param {any} value
 */
export function yrs_map_set_primitive(handle, map_id, key, value) {
    const ptr0 = passStringToWasm0(key, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
    const len0 = WASM_VECTOR_LEN;
    const ret = wasm.yrs_map_set_primitive(handle, map_id, ptr0, len0, value);
    if (ret[1]) {
        throw takeFromExternrefTable0(ret[0]);
    }
}

/**
 * @param {number} handle
 * @param {number} map_id
 * @returns {number}
 */
export function yrs_map_size(handle, map_id) {
    const ret = wasm.yrs_map_size(handle, map_id);
    if (ret[2]) {
        throw takeFromExternrefTable0(ret[1]);
    }
    return ret[0] >>> 0;
}

/**
 * @param {number} handle
 * @param {number} map_id
 * @param {string} path_json
 * @returns {string}
 */
export function yrs_map_stabilize_indexed_path(handle, map_id, path_json) {
    let deferred3_0;
    let deferred3_1;
    try {
        const ptr0 = passStringToWasm0(path_json, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.yrs_map_stabilize_indexed_path(handle, map_id, ptr0, len0);
        var ptr2 = ret[0];
        var len2 = ret[1];
        if (ret[3]) {
            ptr2 = 0; len2 = 0;
            throw takeFromExternrefTable0(ret[2]);
        }
        deferred3_0 = ptr2;
        deferred3_1 = len2;
        return getStringFromWasm0(ptr2, len2);
    } finally {
        wasm.__wbindgen_free(deferred3_0, deferred3_1, 1);
    }
}

/**
 * @param {number} handle
 * @param {number} map_id
 * @returns {string}
 */
export function yrs_map_to_prelim_json(handle, map_id) {
    let deferred2_0;
    let deferred2_1;
    try {
        const ret = wasm.yrs_map_to_prelim_json(handle, map_id);
        var ptr1 = ret[0];
        var len1 = ret[1];
        if (ret[3]) {
            ptr1 = 0; len1 = 0;
            throw takeFromExternrefTable0(ret[2]);
        }
        deferred2_0 = ptr1;
        deferred2_1 = len1;
        return getStringFromWasm0(ptr1, len1);
    } finally {
        wasm.__wbindgen_free(deferred2_0, deferred2_1, 1);
    }
}

/**
 * @param {number} handle
 * @param {number} map_id
 * @param {string} value_json
 * @returns {boolean}
 */
export function yrs_map_write_drawing_format_specific(handle, map_id, value_json) {
    const ptr0 = passStringToWasm0(value_json, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
    const len0 = WASM_VECTOR_LEN;
    const ret = wasm.yrs_map_write_drawing_format_specific(handle, map_id, ptr0, len0);
    if (ret[2]) {
        throw takeFromExternrefTable0(ret[1]);
    }
    return ret[0] !== 0;
}

/**
 * Write normalized drawing geometry directly into a `YrsMap` inside `YRS_DOC_ARENA`.
 * @param {number} handle
 * @param {number} map_id
 * @param {string} shapes_json
 */
export function yrs_map_write_drawing_geometry(handle, map_id, shapes_json) {
    const ptr0 = passStringToWasm0(shapes_json, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
    const len0 = WASM_VECTOR_LEN;
    const ret = wasm.yrs_map_write_drawing_geometry(handle, map_id, ptr0, len0);
    if (ret[1]) {
        throw takeFromExternrefTable0(ret[0]);
    }
}

/**
 * @param {number} handle
 * @param {number} by_id_ref
 * @param {number} order_ref
 * @param {string} array_key
 * @returns {string}
 */
export function yrs_read_indexed_pair_ids(handle, by_id_ref, order_ref, array_key) {
    let deferred3_0;
    let deferred3_1;
    try {
        const ptr0 = passStringToWasm0(array_key, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.yrs_read_indexed_pair_ids(handle, by_id_ref, order_ref, ptr0, len0);
        var ptr2 = ret[0];
        var len2 = ret[1];
        if (ret[3]) {
            ptr2 = 0; len2 = 0;
            throw takeFromExternrefTable0(ret[2]);
        }
        deferred3_0 = ptr2;
        deferred3_1 = len2;
        return getStringFromWasm0(ptr2, len2);
    } finally {
        wasm.__wbindgen_free(deferred3_0, deferred3_1, 1);
    }
}

/**
 * Read live deduplicated IDs of a keyed pair (`*ById` + `*Order`).
 * @param {number} handle
 * @param {number} by_id_map_id
 * @param {number} order_array_id
 * @param {string} array_key
 * @returns {string}
 */
export function yrs_read_live_indexed_pair_ids(handle, by_id_map_id, order_array_id, array_key) {
    let deferred3_0;
    let deferred3_1;
    try {
        const ptr0 = passStringToWasm0(array_key, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.yrs_read_live_indexed_pair_ids(handle, by_id_map_id, order_array_id, ptr0, len0);
        var ptr2 = ret[0];
        var len2 = ret[1];
        if (ret[3]) {
            ptr2 = 0; len2 = 0;
            throw takeFromExternrefTable0(ret[2]);
        }
        deferred3_0 = ptr2;
        deferred3_1 = len2;
        return getStringFromWasm0(ptr2, len2);
    } finally {
        wasm.__wbindgen_free(deferred3_0, deferred3_1, 1);
    }
}

/**
 * @param {number} handle
 * @param {number} arr_id
 * @returns {string}
 */
export function yrs_ref_array_to_json(handle, arr_id) {
    let deferred2_0;
    let deferred2_1;
    try {
        const ret = wasm.yrs_ref_array_to_json(handle, arr_id);
        var ptr1 = ret[0];
        var len1 = ret[1];
        if (ret[3]) {
            ptr1 = 0; len1 = 0;
            throw takeFromExternrefTable0(ret[2]);
        }
        deferred2_0 = ptr1;
        deferred2_1 = len1;
        return getStringFromWasm0(ptr1, len1);
    } finally {
        wasm.__wbindgen_free(deferred2_0, deferred2_1, 1);
    }
}

/**
 * @param {number} handle
 * @param {number} map_id
 * @returns {string}
 */
export function yrs_ref_map_to_json(handle, map_id) {
    let deferred2_0;
    let deferred2_1;
    try {
        const ret = wasm.yrs_ref_map_to_json(handle, map_id);
        var ptr1 = ret[0];
        var len1 = ret[1];
        if (ret[3]) {
            ptr1 = 0; len1 = 0;
            throw takeFromExternrefTable0(ret[2]);
        }
        deferred2_0 = ptr1;
        deferred2_1 = len1;
        return getStringFromWasm0(ptr1, len1);
    } finally {
        wasm.__wbindgen_free(deferred2_0, deferred2_1, 1);
    }
}

/**
 * @param {number} handle
 * @param {number} text_id
 * @param {number} index
 * @param {number} len
 */
export function yrs_text_delete(handle, text_id, index, len) {
    const ret = wasm.yrs_text_delete(handle, text_id, index, len);
    if (ret[1]) {
        throw takeFromExternrefTable0(ret[0]);
    }
}

/**
 * @param {number} handle
 * @param {number} text_id
 * @param {number} index
 * @param {string} chunk
 */
export function yrs_text_insert(handle, text_id, index, chunk) {
    const ptr0 = passStringToWasm0(chunk, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
    const len0 = WASM_VECTOR_LEN;
    const ret = wasm.yrs_text_insert(handle, text_id, index, ptr0, len0);
    if (ret[1]) {
        throw takeFromExternrefTable0(ret[0]);
    }
}

/**
 * @param {number} handle
 * @param {number} text_id
 * @returns {number}
 */
export function yrs_text_len(handle, text_id) {
    const ret = wasm.yrs_text_len(handle, text_id);
    if (ret[2]) {
        throw takeFromExternrefTable0(ret[1]);
    }
    return ret[0] >>> 0;
}

/**
 * @param {number} handle
 * @param {number} text_id
 * @returns {string}
 */
export function yrs_text_to_string(handle, text_id) {
    let deferred2_0;
    let deferred2_1;
    try {
        const ret = wasm.yrs_text_to_string(handle, text_id);
        var ptr1 = ret[0];
        var len1 = ret[1];
        if (ret[3]) {
            ptr1 = 0; len1 = 0;
            throw takeFromExternrefTable0(ret[2]);
        }
        deferred2_0 = ptr1;
        deferred2_1 = len1;
        return getStringFromWasm0(ptr1, len1);
    } finally {
        wasm.__wbindgen_free(deferred2_0, deferred2_1, 1);
    }
}

function __wbg_get_imports(memory) {
    const import0 = {
        __proto__: null,
        __wbg___wbindgen_boolean_get_7f1c4dd217655ab6: function(arg0) {
            const v = arg0;
            const ret = typeof(v) === 'boolean' ? v : undefined;
            return isLikeNone(ret) ? 0xFFFFFF : ret ? 1 : 0;
        },
        __wbg___wbindgen_debug_string_6cf0badf0b90f6ef: function(arg0, arg1) {
            const ret = debugString(arg1);
            const ptr1 = passStringToWasm0(ret, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
            const len1 = WASM_VECTOR_LEN;
            getDataViewMemory0().setInt32(arg0 + 4 * 1, len1, true);
            getDataViewMemory0().setInt32(arg0 + 4 * 0, ptr1, true);
        },
        __wbg___wbindgen_is_function_4500d4795b15e70b: function(arg0) {
            const ret = typeof(arg0) === 'function';
            return ret;
        },
        __wbg___wbindgen_is_null_5467e07e008308e7: function(arg0) {
            const ret = arg0 === null;
            return ret;
        },
        __wbg___wbindgen_is_undefined_1296fcc83c2da07a: function(arg0) {
            const ret = arg0 === undefined;
            return ret;
        },
        __wbg___wbindgen_number_get_3330675b4e5c3680: function(arg0, arg1) {
            const obj = arg1;
            const ret = typeof(obj) === 'number' ? obj : undefined;
            getDataViewMemory0().setFloat64(arg0 + 8 * 1, isLikeNone(ret) ? 0 : ret, true);
            getDataViewMemory0().setInt32(arg0 + 4 * 0, !isLikeNone(ret), true);
        },
        __wbg___wbindgen_string_get_7b8bc463f6cbeefe: function(arg0, arg1) {
            const obj = arg1;
            const ret = typeof(obj) === 'string' ? obj : undefined;
            var ptr1 = isLikeNone(ret) ? 0 : passStringToWasm0(ret, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
            var len1 = WASM_VECTOR_LEN;
            getDataViewMemory0().setInt32(arg0 + 4 * 1, len1, true);
            getDataViewMemory0().setInt32(arg0 + 4 * 0, ptr1, true);
        },
        __wbg___wbindgen_throw_89ca9e2c67795ec1: function(arg0, arg1) {
            throw new Error(getStringFromWasm0(arg0, arg1));
        },
        __wbg_call_3eadb5cea0462653: function() { return handleError(function (arg0, arg1, arg2) {
            const ret = arg0.call(arg1, arg2);
            return ret;
        }, arguments); },
        __wbg_call_dcf4c86f489d6628: function() { return handleError(function (arg0, arg1, arg2, arg3, arg4) {
            const ret = arg0.call(arg1, arg2, arg3, arg4);
            return ret;
        }, arguments); },
        __wbg_error_a6fa202b58aa1cd3: function(arg0, arg1) {
            let deferred0_0;
            let deferred0_1;
            try {
                deferred0_0 = arg0;
                deferred0_1 = arg1;
                console.error(getStringFromWasm0(arg0, arg1));
            } finally {
                wasm.__wbindgen_free(deferred0_0, deferred0_1, 1);
            }
        },
        __wbg_error_d0b9fd88b7a19297: function(arg0) {
            console.error(arg0);
        },
        __wbg_getRandomValues_127d43fea0fcc894: function() { return handleError(function (arg0) {
            globalThis.crypto.getRandomValues(arg0);
        }, arguments); },
        __wbg_getRandomValues_3e8db381f1d686d6: function() { return handleError(function (arg0) {
            globalThis.crypto.getRandomValues(arg0);
        }, arguments); },
        __wbg_getTime_4b23931c93d819bb: function(arg0) {
            const ret = arg0.getTime();
            return ret;
        },
        __wbg_get_229657ec2da079cd: function(arg0, arg1) {
            const ret = arg0[arg1 >>> 0];
            return ret;
        },
        __wbg_get_89f3a4c398b4872e: function() { return handleError(function (arg0, arg1) {
            const ret = Reflect.get(arg0, arg1);
            return ret;
        }, arguments); },
        __wbg_get_unchecked_ae4d1600970be7c3: function(arg0, arg1) {
            const ret = arg0[arg1 >>> 0];
            return ret;
        },
        __wbg_instanceof_ArrayBuffer_4f2b9b5ed416155d: function(arg0) {
            let result;
            try {
                result = arg0 instanceof ArrayBuffer;
            } catch (_) {
                result = false;
            }
            const ret = result;
            return ret;
        },
        __wbg_instanceof_Uint8Array_6482c66fce35827d: function(arg0) {
            let result;
            try {
                result = arg0 instanceof Uint8Array;
            } catch (_) {
                result = false;
            }
            const ret = result;
            return ret;
        },
        __wbg_isArray_fe5201bfdab7e39d: function(arg0) {
            const ret = Array.isArray(arg0);
            return ret;
        },
        __wbg_length_f875d3a041bab91a: function(arg0) {
            const ret = arg0.length;
            return ret;
        },
        __wbg_length_feaf2a40e5f9755a: function(arg0) {
            const ret = arg0.length;
            return ret;
        },
        __wbg_log_240aa86e7eb48d31: function(arg0) {
            console.log(arg0);
        },
        __wbg_new_0_e8782c8df6122565: function() {
            const ret = new Date();
            return ret;
        },
        __wbg_new_227d7c05414eb861: function() {
            const ret = new Error();
            return ret;
        },
        __wbg_new_6e7681a5f6f98ceb: function(arg0) {
            const ret = new Uint8Array(arg0);
            return ret;
        },
        __wbg_new_6feff3e11e4d0799: function() {
            const ret = new Object();
            return ret;
        },
        __wbg_new_ff7f9cc4c9a4a0cf: function() {
            const ret = new Array();
            return ret;
        },
        __wbg_new_from_slice_a5be53238f31f9f7: function(arg0, arg1) {
            const ret = new Uint8Array(getArrayU8FromWasm0(arg0, arg1));
            return ret;
        },
        __wbg_new_with_length_107656ef9fde9f97: function(arg0) {
            const ret = new Array(arg0 >>> 0);
            return ret;
        },
        __wbg_new_with_length_3217a89bbca17214: function(arg0) {
            const ret = new Uint8Array(arg0 >>> 0);
            return ret;
        },
        __wbg_parse_b03588c4ad83b7b2: function() { return handleError(function (arg0, arg1) {
            const ret = JSON.parse(getStringFromWasm0(arg0, arg1));
            return ret;
        }, arguments); },
        __wbg_prototypesetcall_37f00e1be5c4015a: function(arg0, arg1, arg2) {
            Uint8Array.prototype.set.call(getArrayU8FromWasm0(arg0, arg1), arg2);
        },
        __wbg_push_3584053bd77475ee: function(arg0, arg1) {
            const ret = arg0.push(arg1);
            return ret;
        },
        __wbg_set_409333732b484ee7: function() { return handleError(function (arg0, arg1, arg2) {
            const ret = Reflect.set(arg0, arg1, arg2);
            return ret;
        }, arguments); },
        __wbg_set_601f3e1d081df3ac: function(arg0, arg1, arg2) {
            arg0[arg1 >>> 0] = arg2;
        },
        __wbg_stack_3b0d974bbf31e44f: function(arg0, arg1) {
            const ret = arg1.stack;
            const ptr1 = passStringToWasm0(ret, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
            const len1 = WASM_VECTOR_LEN;
            getDataViewMemory0().setInt32(arg0 + 4 * 1, len1, true);
            getDataViewMemory0().setInt32(arg0 + 4 * 0, ptr1, true);
        },
        __wbg_static_accessor_GLOBAL_280fe6a619bbfbf6: function() {
            const ret = typeof global === 'undefined' ? null : global;
            return isLikeNone(ret) ? 0 : addToExternrefTable0(ret);
        },
        __wbg_static_accessor_GLOBAL_THIS_12c1f4811ec605d1: function() {
            const ret = typeof globalThis === 'undefined' ? null : globalThis;
            return isLikeNone(ret) ? 0 : addToExternrefTable0(ret);
        },
        __wbg_static_accessor_SELF_3a156961626f54d9: function() {
            const ret = typeof self === 'undefined' ? null : self;
            return isLikeNone(ret) ? 0 : addToExternrefTable0(ret);
        },
        __wbg_static_accessor_WINDOW_210015b3eb6018a4: function() {
            const ret = typeof window === 'undefined' ? null : window;
            return isLikeNone(ret) ? 0 : addToExternrefTable0(ret);
        },
        __wbg_stringify_ab2dc46051bc59b7: function() { return handleError(function (arg0) {
            const ret = JSON.stringify(arg0);
            return ret;
        }, arguments); },
        __wbg_subarray_a61f483a625b1793: function(arg0, arg1, arg2) {
            const ret = arg0.subarray(arg1 >>> 0, arg2 >>> 0);
            return ret;
        },
        __wbg_warn_998077100f0e7387: function(arg0) {
            console.warn(arg0);
        },
        __wbindgen_cast_0000000000000001: function(arg0) {
            // Cast intrinsic for `F64 -> Externref`.
            const ret = arg0;
            return ret;
        },
        __wbindgen_cast_0000000000000002: function(arg0, arg1) {
            // Cast intrinsic for `Ref(String) -> Externref`.
            const ret = getStringFromWasm0(arg0, arg1);
            return ret;
        },
        __wbindgen_init_externref_table: function() {
            const table = wasm.__wbindgen_externrefs;
            const offset = table.grow(4);
            table.set(0, undefined);
            table.set(offset + 0, undefined);
            table.set(offset + 1, null);
            table.set(offset + 2, true);
            table.set(offset + 3, false);
        },
        memory: memory || new WebAssembly.Memory({initial:115,maximum:32768,shared:true}),
    };
    return {
        __proto__: null,
        "./babelfont_fontc_web_bg.js": import0,
    };
}

function addToExternrefTable0(obj) {
    const idx = wasm.__externref_table_alloc();
    wasm.__wbindgen_externrefs.set(idx, obj);
    return idx;
}

function debugString(val) {
    // primitive types
    const type = typeof val;
    if (type == 'number' || type == 'boolean' || val == null) {
        return  `${val}`;
    }
    if (type == 'string') {
        return `"${val}"`;
    }
    if (type == 'symbol') {
        const description = val.description;
        if (description == null) {
            return 'Symbol';
        } else {
            return `Symbol(${description})`;
        }
    }
    if (type == 'function') {
        const name = val.name;
        if (typeof name == 'string' && name.length > 0) {
            return `Function(${name})`;
        } else {
            return 'Function';
        }
    }
    // objects
    if (Array.isArray(val)) {
        const length = val.length;
        let debug = '[';
        if (length > 0) {
            debug += debugString(val[0]);
        }
        for(let i = 1; i < length; i++) {
            debug += ', ' + debugString(val[i]);
        }
        debug += ']';
        return debug;
    }
    // Test for built-in
    const builtInMatches = /\[object ([^\]]+)\]/.exec(toString.call(val));
    let className;
    if (builtInMatches && builtInMatches.length > 1) {
        className = builtInMatches[1];
    } else {
        // Failed to match the standard '[object ClassName]'
        return toString.call(val);
    }
    if (className == 'Object') {
        // we're a user defined class or Object
        // JSON.stringify avoids problems with cycles, and is generally much
        // easier than looping through ownProperties of `val`.
        try {
            return 'Object(' + JSON.stringify(val) + ')';
        } catch (_) {
            return 'Object';
        }
    }
    // errors
    if (val instanceof Error) {
        return `${val.name}: ${val.message}\n${val.stack}`;
    }
    // TODO we could test for more things here, like `Set`s and `Map`s.
    return className;
}

function getArrayF64FromWasm0(ptr, len) {
    ptr = ptr >>> 0;
    return getFloat64ArrayMemory0().subarray(ptr / 8, ptr / 8 + len);
}

function getArrayI32FromWasm0(ptr, len) {
    ptr = ptr >>> 0;
    return getInt32ArrayMemory0().subarray(ptr / 4, ptr / 4 + len);
}

function getArrayJsValueFromWasm0(ptr, len) {
    ptr = ptr >>> 0;
    const mem = getDataViewMemory0();
    const result = [];
    for (let i = ptr; i < ptr + 4 * len; i += 4) {
        result.push(wasm.__wbindgen_externrefs.get(mem.getUint32(i, true)));
    }
    wasm.__externref_drop_slice(ptr, len);
    return result;
}

function getArrayU8FromWasm0(ptr, len) {
    ptr = ptr >>> 0;
    return getUint8ArrayMemory0().subarray(ptr / 1, ptr / 1 + len);
}

let cachedDataViewMemory0 = null;
function getDataViewMemory0() {
    if (cachedDataViewMemory0 === null || cachedDataViewMemory0.buffer !== wasm.memory.buffer) {
        cachedDataViewMemory0 = new DataView(wasm.memory.buffer);
    }
    return cachedDataViewMemory0;
}

let cachedFloat64ArrayMemory0 = null;
function getFloat64ArrayMemory0() {
    if (cachedFloat64ArrayMemory0 === null || cachedFloat64ArrayMemory0.buffer !== wasm.memory.buffer) {
        cachedFloat64ArrayMemory0 = new Float64Array(wasm.memory.buffer);
    }
    return cachedFloat64ArrayMemory0;
}

let cachedInt32ArrayMemory0 = null;
function getInt32ArrayMemory0() {
    if (cachedInt32ArrayMemory0 === null || cachedInt32ArrayMemory0.buffer !== wasm.memory.buffer) {
        cachedInt32ArrayMemory0 = new Int32Array(wasm.memory.buffer);
    }
    return cachedInt32ArrayMemory0;
}

function getStringFromWasm0(ptr, len) {
    ptr = ptr >>> 0;
    return decodeText(ptr, len);
}

let cachedUint8ArrayMemory0 = null;
function getUint8ArrayMemory0() {
    if (cachedUint8ArrayMemory0 === null || cachedUint8ArrayMemory0.buffer !== wasm.memory.buffer) {
        cachedUint8ArrayMemory0 = new Uint8Array(wasm.memory.buffer);
    }
    return cachedUint8ArrayMemory0;
}

function handleError(f, args) {
    try {
        return f.apply(this, args);
    } catch (e) {
        const idx = addToExternrefTable0(e);
        wasm.__wbindgen_exn_store(idx);
    }
}

function isLikeNone(x) {
    return x === undefined || x === null;
}

function passArray8ToWasm0(arg, malloc) {
    const ptr = malloc(arg.length * 1, 1) >>> 0;
    getUint8ArrayMemory0().set(arg, ptr / 1);
    WASM_VECTOR_LEN = arg.length;
    return ptr;
}

function passStringToWasm0(arg, malloc, realloc) {
    if (realloc === undefined) {
        const buf = cachedTextEncoder.encode(arg);
        const ptr = malloc(buf.length, 1) >>> 0;
        getUint8ArrayMemory0().subarray(ptr, ptr + buf.length).set(buf);
        WASM_VECTOR_LEN = buf.length;
        return ptr;
    }

    let len = arg.length;
    let ptr = malloc(len, 1) >>> 0;

    const mem = getUint8ArrayMemory0();

    let offset = 0;

    for (; offset < len; offset++) {
        const code = arg.charCodeAt(offset);
        if (code > 0x7F) break;
        mem[ptr + offset] = code;
    }
    if (offset !== len) {
        if (offset !== 0) {
            arg = arg.slice(offset);
        }
        ptr = realloc(ptr, len, len = offset + arg.length * 3, 1) >>> 0;
        const view = getUint8ArrayMemory0().subarray(ptr + offset, ptr + len);
        const ret = cachedTextEncoder.encodeInto(arg, view);

        offset += ret.written;
        ptr = realloc(ptr, len, offset, 1) >>> 0;
    }

    WASM_VECTOR_LEN = offset;
    return ptr;
}

function takeFromExternrefTable0(idx) {
    const value = wasm.__wbindgen_externrefs.get(idx);
    wasm.__externref_table_dealloc(idx);
    return value;
}

let cachedTextDecoder = (typeof TextDecoder !== 'undefined' ? new TextDecoder('utf-8', { ignoreBOM: true, fatal: true }) : undefined);
if (cachedTextDecoder) cachedTextDecoder.decode();

const MAX_SAFARI_DECODE_BYTES = 2146435072;
let numBytesDecoded = 0;
function decodeText(ptr, len) {
    numBytesDecoded += len;
    if (numBytesDecoded >= MAX_SAFARI_DECODE_BYTES) {
        cachedTextDecoder = new TextDecoder('utf-8', { ignoreBOM: true, fatal: true });
        cachedTextDecoder.decode();
        numBytesDecoded = len;
    }
    return cachedTextDecoder.decode(getUint8ArrayMemory0().slice(ptr, ptr + len));
}

const cachedTextEncoder = (typeof TextEncoder !== 'undefined' ? new TextEncoder() : undefined);

if (cachedTextEncoder) {
    cachedTextEncoder.encodeInto = function (arg, view) {
        const buf = cachedTextEncoder.encode(arg);
        view.set(buf);
        return {
            read: arg.length,
            written: buf.length
        };
    };
}

let WASM_VECTOR_LEN = 0;

let wasmModule, wasm;
function __wbg_finalize_init(instance, module, thread_stack_size) {
    wasm = instance.exports;
    wasmModule = module;
    cachedDataViewMemory0 = null;
    cachedFloat64ArrayMemory0 = null;
    cachedInt32ArrayMemory0 = null;
    cachedUint8ArrayMemory0 = null;
    if (typeof thread_stack_size !== 'undefined' && (typeof thread_stack_size !== 'number' || thread_stack_size === 0 || thread_stack_size % 65536 !== 0)) {
        throw new Error('invalid stack size');
    }

    wasm.__wbindgen_start(thread_stack_size);
    return wasm;
}

async function __wbg_load(module, imports) {
    if (typeof Response === 'function' && module instanceof Response) {
        if (typeof WebAssembly.instantiateStreaming === 'function') {
            try {
                return await WebAssembly.instantiateStreaming(module, imports);
            } catch (e) {
                const validResponse = module.ok && expectedResponseType(module.type);

                if (validResponse && module.headers.get('Content-Type') !== 'application/wasm') {
                    console.warn("`WebAssembly.instantiateStreaming` failed because your server does not serve Wasm with `application/wasm` MIME type. Falling back to `WebAssembly.instantiate` which is slower. Original error:\n", e);

                } else { throw e; }
            }
        }

        const bytes = await module.arrayBuffer();
        return await WebAssembly.instantiate(bytes, imports);
    } else {
        const instance = await WebAssembly.instantiate(module, imports);

        if (instance instanceof WebAssembly.Instance) {
            return { instance, module };
        } else {
            return instance;
        }
    }

    function expectedResponseType(type) {
        switch (type) {
            case 'basic': case 'cors': case 'default': return true;
        }
        return false;
    }
}

function initSync(module, memory) {
    if (wasm !== undefined) return wasm;

    let thread_stack_size
    if (module !== undefined) {
        if (Object.getPrototypeOf(module) === Object.prototype) {
            ({module, memory, thread_stack_size} = module)
        } else {
            console.warn('using deprecated parameters for `initSync()`; pass a single object instead')
        }
    }

    const imports = __wbg_get_imports(memory);
    if (!(module instanceof WebAssembly.Module)) {
        module = new WebAssembly.Module(module);
    }
    const instance = new WebAssembly.Instance(module, imports);
    return __wbg_finalize_init(instance, module, thread_stack_size);
}

async function __wbg_init(module_or_path, memory) {
    if (wasm !== undefined) return wasm;

    let thread_stack_size
    if (module_or_path !== undefined) {
        if (Object.getPrototypeOf(module_or_path) === Object.prototype) {
            ({module_or_path, memory, thread_stack_size} = module_or_path)
        } else {
            console.warn('using deprecated parameters for the initialization function; pass a single object instead')
        }
    }

    if (module_or_path === undefined) {
        module_or_path = new URL('babelfont_fontc_web_bg.wasm', import.meta.url);
    }
    const imports = __wbg_get_imports(memory);

    if (typeof module_or_path === 'string' || (typeof Request === 'function' && module_or_path instanceof Request) || (typeof URL === 'function' && module_or_path instanceof URL)) {
        module_or_path = fetch(module_or_path);
    }

    const { instance, module } = await __wbg_load(await module_or_path, imports);

    return __wbg_finalize_init(instance, module, thread_stack_size);
}

export { initSync, __wbg_init as default };
