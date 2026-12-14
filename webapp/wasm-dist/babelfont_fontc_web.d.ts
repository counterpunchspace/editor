/* tslint:disable */
/* eslint-disable */

/**
 * Adds an axis and copies existing masters along it in one batch: one core
 * update (axes, masters, instances) plus one transaction per glyph that
 * writes all of that glyph's new and adjusted layers.
 */
export function add_axis_with_master_copies_yjs(plan_json: string): any;

export function add_master_with_interpolated_layers_yjs(master_json: string): any;

/**
 * Point the live-drag preview compile lane at the already-primed
 * authoritative layout closure. Visual edits must not re-compute the closed
 * glyph set; a cold preview sentinel after overlay-clear would otherwise
 * rebuild a different subset and scramble HarfBuzz glyph IDs.
 */
export function adopt_preview_layout_closure_from_last(): boolean;

/**
 * Apply live-drag layer replacements to a transient preview overlay. This
 * keeps the authoritative Rust Y.Doc and committed caches untouched until
 * mouseup sends the real bridge packet through `apply_yjs_update`.
 */
export function apply_preview_layer_overlay(layer_updates_json: string, update_metadata_json: string): string;

/**
 * Stage `PREVIEW_OVERLAY` directly from `SHARED_PREVIEW_GLYPHS` in shared WASM
 * memory, avoiding JS proxy reads, `normalizeDrawingForRust`, `postMessage`
 * structured-cloning of layer geometry, and worker `JSON.stringify`.
 */
export function apply_shared_preview_layer_overlay(targets_json: string, update_metadata_json: string): string;

export function apply_yjs_update(update: Uint8Array, update_metadata_json: string): string;

/**
 * Destructive linesweeper boolean on closed path JSON. Independent of Fip001Boolean.
 */
export function boolean_op_paths(op: string, paths_json: string): string;

/**
 * Clear the cached font from memory
 */
export function clear_font_cache(): void;

/**
 * Drop transient live kerning preview overrides.
 */
export function clear_preview_kerning_overlay(): void;

/**
 * Drop all transient live-drag preview overlay state.
 */
export function clear_preview_layer_overlay(): void;

/**
 * Compute layout closure from AFDKO feature text and glyph names without a
 * cached full font. Used for sparse cloud hydration before glyph shards load.
 */
export function close_layout_from_fea(feature_code: string, glyph_names_json: string, seed_names_json: string): string;

export function compile_babelfont(babelfont_json: string, options: any): Uint8Array;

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
 */
export function compile_cached_font(options: any): Uint8Array;

/**
 * Compile cached font using the last primed layout closure subset.
 */
export function compile_cached_font_from_last_layout_closure(options: any): Uint8Array;

/**
 * Compile the current cached font, store its bytes in the debug cache, and
 * return only the stable hash used to retrieve those bytes later.
 */
export function compile_cached_font_to_debug_hash(options: any): string;

/**
 * Compile the committed-state debug cached font using the last primed debug
 * layout closure subset. Returns a stable hash key for retrieving the cached
 * font bytes via get_debug_cached_font_bytes().
 */
export function compile_debug_cached_font_from_last_layout_closure(options: any): string;

/**
 * preview layout closure subset.
 */
export function compile_preview_cached_font_from_last_layout_closure(options: any): Uint8Array;

export function core_analyze_opentype_code(code: string): string;

export function core_collect_feature_lines_referencing_deleted_glyphs(code: string, deleted_json: string): string;

export function core_comment_out_feature_lines_referencing_deleted_glyphs(code: string, deleted_json: string): string;

export function core_compute_drawing_fingerprint(drawing_json: string): string | undefined;

export function core_count_deleted_glyph_tokens_in_feature_code(code: string, deleted_json: string): number;

export function core_extend_axes_for_designspace_location(axes_json: string, design_loc_json: string): string;

export function core_feature_code_references_deleted_glyph(code: string, deleted_json: string): boolean;

export function core_intersect_paths_with_line(paths_json: string, x1: number, y1: number, x2: number, y2: number): string;

export function core_join_cubics(a_json: string, b_json: string, tolerance: number): string;

/**
 * Parse a Glyphs/Counterpunch metrics key using `counterpunch_core::metrics::parse_metrics_key_with_glyphs`.
 */
export function core_parse_metrics_key(raw_key: string, glyph_names_json: string): string;

export function core_paths_bounds(paths_json: string): string;

export function core_strip_deleted_glyph_tokens_from_class_code(code: string, deleted_json: string): string;

export function core_svg_path_bounds(svg_d: string): string;

/**
 * [`ufo_glyph_files_for_paths`] for a designspace project: the glyphs that
 * changed `.glif` files belong to, with each glyph's files in every UFO.
 */
export function designspace_glyph_files_for_paths(document: string, layout_entries_json: string, paths_json: string): string;

/**
 * The UFOs a designspace document's sources live in, as a JSON array of
 * paths relative to the document.
 */
export function designspace_source_files(document: string): string;

export function doc_anchor_get_x(handle: number, glyph_idx: number, layer_idx: number, anchor_idx: number): number;

export function doc_anchor_get_y(handle: number, glyph_idx: number, layer_idx: number, anchor_idx: number): number;

export function doc_anchor_set_xy(handle: number, glyph_idx: number, layer_idx: number, anchor_idx: number, x: number, y: number): boolean;

export function doc_array_len(handle: number, path_json: string): number;

export function doc_array_push_json(handle: number, path_json: string, value_json: string): number;

export function doc_array_splice_json(handle: number, path_json: string, start: number, delete_count: number, items_json: string): string;

/**
 * Calculate outline interpolation compatibility across a glyph's drawings in Rust.
 */
export function doc_calculate_outline_compatibility(handle: number, glyph_name: string): string;

export function doc_close(handle: number): boolean;

/**
 * Collect all glyph names transitively referencing any glyph in `seed_glyphs_json`.
 */
export function doc_collect_component_dependents(handle: number, seed_glyphs_json: string): string;

export function doc_compile(handle: number, options_json: string): Uint8Array;

export function doc_component_set_translation(handle: number, glyph_idx: number, layer_idx: number, shape_idx: number, tx: number, ty: number): boolean;

/**
 * Convert matching manual components to automatic in Rust.
 */
export function doc_convert_matching_manual_components(handle: number, publish_mode: number): string;

export function doc_copy(handle: number): number;

export function doc_delete_path(handle: number, path_json: string): boolean;

export function doc_drawing_bounds(handle: number, glyph_idx: number, layer_idx: number, include_anchors: boolean): Float64Array;

export function doc_drawing_get_width(handle: number, glyph_idx: number, layer_idx: number): number;

/**
 * Compute drawing horizontal slice bounds `[min_x, max_x]` at `y` directly in Rust.
 */
export function doc_drawing_horizontal_slice_bounds(handle: number, glyph_idx: number, layer_idx: number, y: number): string;

/**
 * Compute drawing LSB directly in Rust (`counterpunch_core::metrics::drawing_lsb`).
 */
export function doc_drawing_lsb(handle: number, glyph_idx: number, layer_idx: number): number;

export function doc_drawing_path_indices(handle: number, glyph_idx: number, layer_idx: number): Int32Array;

/**
 * Compute drawing RSB directly in Rust (`counterpunch_core::metrics::drawing_rsb`).
 */
export function doc_drawing_rsb(handle: number, glyph_idx: number, layer_idx: number): number;

export function doc_drawing_set_width(handle: number, glyph_idx: number, layer_idx: number, width: number): boolean;

/**
 * Return ordered candidate target anchor names for component `comp_idx` in an
 * automatic-aligned drawing, computed in canonical Rust.
 */
export function doc_get_automatic_component_target_anchor_options(handle: number, glyph_idx: number, layer_idx: number, comp_idx: number): string;

/**
 * Compute canonical automatic composition layout for a single drawing in Rust.
 */
export function doc_get_automatic_composition_layout(handle: number, glyph_idx: number, layer_idx: number, allow_manual: boolean): string;

export function doc_get_f64(handle: number, path_json: string): number;

export function doc_get_path_json(handle: number, path_json: string): string;

export function doc_get_str(handle: number, path_json: string): any;

export function doc_glyph_count(handle: number): number;

export function doc_glyph_drawing_indices(handle: number, glyph_idx: number): Int32Array;

export function doc_glyph_index_by_name(handle: number, name: string): number;

export function doc_glyph_names_json(handle: number): string;

export function doc_has_path(handle: number, path_json: string): boolean;

/**
 * Runtime memory diagnostic proving 1-copy unification: reports glyph counts,
 * exact `Arc::ptr_eq` pointer overlap between `DOC_STORE` and `SHARED_ACTIVE_FONT`,
 * and whether worker `FONT_CACHE` / `Y_DOC` / `DORMANT_GLYPH_STATES` are empty.
 */
export function doc_memory_diagnostics(handle: number): string;

/**
 * Coarse-grained single-call cascading edit: move anchor `(x, y)` + recompose
 * all automatic composite & metrics-key dependents in Rust + publish to shared
 * memory (`publish_mode`: 0=none, 1=preview, 2=active). Zero JSON on input!
 */
export function doc_move_anchor_and_cascade(handle: number, glyph_idx: number, layer_idx: number, anchor_idx: number, x: number, y: number, publish_mode: number): string;

/**
 * Coarse-grained single-call cascading edit: move node `(x, y)` + recompose cascade.
 */
export function doc_move_node_and_cascade(handle: number, glyph_idx: number, layer_idx: number, shape_idx: number, node_idx: number, x: number, y: number, publish_mode: number): string;

export function doc_node_count(handle: number, glyph_idx: number, layer_idx: number, shape_idx: number): number;

export function doc_node_get_x(handle: number, glyph_idx: number, layer_idx: number, shape_idx: number, node_idx: number): number;

export function doc_node_get_y(handle: number, glyph_idx: number, layer_idx: number, shape_idx: number, node_idx: number): number;

export function doc_node_set_xy(handle: number, glyph_idx: number, layer_idx: number, shape_idx: number, node_idx: number, x: number, y: number): boolean;

export function doc_object_keys_json(handle: number, path_json: string): string;

export function doc_open_json(json: string): number;

/**
 * Parse a Glyphs/Babelfont metrics key expression using canonical Rust parser.
 */
export function doc_parse_metrics_key(raw: string): string;

/**
 * Collapse curve segment `segment_idx` back to a straight `Line` in place.
 */
export function doc_path_collapse_segment(handle: number, glyph_idx: number, layer_idx: number, shape_idx: number, segment_idx: number): boolean;

/**
 * Convert straight `Line` segment `segment_idx` into a cubic `Curve` in place.
 */
export function doc_path_curve_segment(handle: number, glyph_idx: number, layer_idx: number, shape_idx: number, segment_idx: number): boolean;

/**
 * Delete nodes from a path in Rust using canonical `babelfont::Path::delete_keeping_shape`
 * (`join_bez` curve fitting). Returns JSON array of surviving nodes.
 */
export function doc_path_delete_keeping_shape(handle: number, glyph_idx: number, layer_idx: number, shape_idx: number, node_indices_json: string, tolerance: number): boolean;

/**
 * Split segment `segment_idx` at parameter `t ∈ (0, 1)` in place inside `RustDoc`.
 * Returns the inserted on-curve node index, or `-1` on failure.
 */
export function doc_path_insert_node(handle: number, glyph_idx: number, layer_idx: number, shape_idx: number, segment_idx: number, t: number): number;

/**
 * Reverse a path's contour direction in place inside `RustDoc`.
 */
export function doc_path_reverse(handle: number, glyph_idx: number, layer_idx: number, shape_idx: number): boolean;

/**
 * Preflight glyph deletions directly in Rust (`counterpunch_core::preflight`).
 */
export function doc_preflight_delete_glyphs(handle: number, names_json: string): string;

/**
 * Preflight manual-to-automatic component conversion in Rust.
 */
export function doc_preflight_manual_component_conversion(handle: number): string;

/**
 * Publish `DOC_STORE[handle]`'s current `Arc<babelfont::Glyph>` pointers and
 * cached header `Arc` to `SHARED_ACTIVE_FONT` lock-free (~2 µs on glyph edits).
 * When `merge_into_existing` is true (sparse local open where `SHARED_ACTIVE_FONT`
 * still holds unhydrated glyphs), patches `DOC_STORE`'s glyphs into the existing
 * `SHARED_ACTIVE_FONT` without dropping unhydrated glyphs.
 */
export function doc_publish_shared_active_font(handle: number, merge_into_existing: boolean): number;

/**
 * O(1) incremental publish for glyph-only edits (`!meta_changed`): clones only
 * the `Vec<Arc<Glyph>>` pointer array (~8 KB) of `SHARED_ACTIVE_FONT` and swaps
 * in the updated `Arc<babelfont::Glyph>` pointers for `changed_glyphs_json`.
 * Falls back to full `doc_publish_shared_active_font` if `SHARED_ACTIVE_FONT`
 * is empty or any changed glyph is missing/untyped.
 */
export function doc_publish_shared_active_font_delta(handle: number, changed_glyphs_json: string, merge_into_existing: boolean): number;

/**
 * Publish live-drag preview `Arc<babelfont::Glyph>` pointers into
 * `SHARED_PREVIEW_GLYPHS` in shared WASM memory (zero geometry cloning, zero
 * JSON across `postMessage`). Merges into any existing preview map so
 * subsequent ticks that only touch a subset of targets never wipe out earlier
 * drag targets (e.g. recomposed composites) before the worker consumes them.
 */
export function doc_publish_shared_preview_glyphs(handle: number, glyph_names_json: string): number;

/**
 * Run `counterpunch_core::recomposition::recompose_cascade` directly on `RustDoc`
 * using cached reverse dependency maps. Returns JSON array of mutated glyph names.
 */
export function doc_recompose_cascade(handle: number, seed_glyphs_json: string, station_id: string | null | undefined, publish_mode: number): string;

/**
 * Scoped cascading recomposition supporting `allowed_glyphs`, `preserve_glyphs`,
 * `skip_self_glyphs`, and `skip_composites` (so live drags with visible-scope
 * filtering run 100% in Rust).
 */
export function doc_recompose_cascade_ex(handle: number, seed_glyphs_json: string, station_id: string | null | undefined, allowed_glyphs_json: string | null | undefined, preserve_glyphs_json: string | null | undefined, skip_self_glyphs_json: string | null | undefined, skip_composites: boolean, publish_mode: number): string;

/**
 * Same as `doc_recompose_cascade_ex`, but also returns compact before/after
 * per-layer diffs (using `FontLayer`'s zero-copy `Arc<SharedUnifiedFont>`
 * before snapshot) so `PatchSyncEngine` can record derived edits without
 * running any TS recomposition or metrics-key loops.
 */
export function doc_recompose_cascade_with_diff(handle: number, seed_glyphs_json: string, station_id: string | null | undefined, allowed_glyphs_json: string | null | undefined, preserve_glyphs_json: string | null | undefined, skip_self_glyphs_json: string | null | undefined, skip_composites: boolean, publish_mode: number): string;

/**
 * Rebuild automatic composites affected by kerning group membership changes.
 */
export function doc_recompose_for_kerning_group_membership(handle: number, glyph_names_json: string, publish_mode: number): string;

/**
 * Same as `doc_recompose_for_kerning_group_membership`, returning compact per-layer diffs
 * so `PatchSyncEngine` can record derived edits when recording is active.
 */
export function doc_recompose_for_kerning_group_membership_with_diff(handle: number, glyph_names_json: string, publish_mode: number): string;

/**
 * Rebuild automatic composites affected by a kerning pair edit `(first_key, second_key)`.
 */
export function doc_recompose_for_kerning_pair(handle: number, first_key: string, second_key: string, station_id: string | null | undefined, publish_mode: number): string;

/**
 * Same as `doc_recompose_for_kerning_pair`, returning compact per-layer diffs
 * so `PatchSyncEngine` can record derived edits when recording is active.
 */
export function doc_recompose_for_kerning_pair_with_diff(handle: number, first_key: string, second_key: string, station_id: string | null | undefined, publish_mode: number): string;

/**
 * Resolve effective LTR kerning between `(left_glyph, right_glyph)` at `station_id`.
 */
export function doc_resolve_ltr_kerning(handle: number, station_id: string, left_glyph: string, right_glyph: string): number;

export function doc_revision(handle: number): number;

export function doc_set_f64(handle: number, path_json: string, value: number): boolean;

/**
 * Coarse-grained single-call cascading edit: set direct LSB + recompose cascade.
 */
export function doc_set_lsb_and_cascade(handle: number, glyph_idx: number, layer_idx: number, target_lsb: number, publish_mode: number): string;

export function doc_set_path_json(handle: number, path_json: string, value_json: string): boolean;

/**
 * Coarse-grained single-call cascading edit: set direct RSB + recompose cascade.
 */
export function doc_set_rsb_and_cascade(handle: number, glyph_idx: number, layer_idx: number, target_rsb: number, publish_mode: number): string;

/**
 * Coarse-grained single-call cascading edit: set advance width + recompose cascade.
 */
export function doc_set_width_and_cascade(handle: number, glyph_idx: number, layer_idx: number, width: number, publish_mode: number): string;

export function doc_shape(handle: number, text: string, location_json: string, features_json: string): string;

export function doc_to_json(handle: number): string;

export function doc_value_kind(handle: number, path_json: string): number;

export function dump_layer_state_json(layer_targets_json: string): string;

/**
 * Return read-only summaries of every worker font cache for live diagnostics.
 *
 * The dump intentionally includes the full feature payload and glyph-name
 * universes, which lets callers compare the Y.Doc, JSON, and native caches
 * after an incremental update without mutating any cache state.
 */
export function dump_worker_cache_state_json(): string;

/**
 * Serialize the worker's complete cached `FONT_CACHE` directly as `.babelfont` JSON.
 */
export function export_cached_font_as_babelfont_json(): string;

/**
 * Run FIP001 boolean subtraction on the cached font and return per-layer
 * outline fingerprints for `glyph_name`. Does not run DropIncompatiblePaths.
 */
export function filtered_boolean_fingerprints(glyph_name: string): any;

/**
 * Read-only retained-size walks for Rust worker caches.
 * Does not serialize full font JSON, encode the Y.Doc, or mutate cache state.
 */
export function get_cache_memory_stats(): string;

/**
 * Retrieve compiled font bytes from the dedicated debug bytes cache.
 */
export function get_debug_cached_font_bytes(font_hash: string): Uint8Array;

export function get_font_axes(font_bytes: Uint8Array): string;

export function get_font_features_with_tables(font_bytes: Uint8Array): string;

export function get_glyph_name(font_bytes: Uint8Array, glyph_id: number): string;

export function get_glyph_order(font_bytes: Uint8Array): string[];

/**
 * Hydrate a batch of glyphs directly from `FONT_CACHE` as a JSON array string.
 */
export function get_glyphs_json_batch(glyph_names_json: string): string;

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
 */
export function get_glyphs_outlines(glyph_names_json: string, location_json: string, flatten_components: boolean): string;

/**
 * Compact binary overview outlines (direct Canvas2D path commands + bounds),
 * eliminating JSON serialization/parsing and duplicate component flattening.
 */
export function get_glyphs_overview_binary(glyph_names_json: string, location_json: string): Uint8Array;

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
 */
export function get_layout_closure(glyph_names_json: string): string;

export function get_stylistic_set_names(font_bytes: Uint8Array): string;

/**
 * Register compiled TTF bytes in the `harfrust` font store. Returns a monotonic font ID.
 */
export function harfrust_create_font(ttf_bytes: Uint8Array): number;

/**
 * Destroy a registered `harfrust` font handle.
 */
export function harfrust_destroy_font(font_id: number): void;

/**
 * Return horizontal advance width for `glyph_id` at current variations (`skrifa`).
 */
export function harfrust_glyph_h_advance(font_id: number, glyph_id: number): number;

/**
 * Return glyph name for `glyph_id` from the `post` table (matching `hbFont.glyphName(gid)`).
 */
export function harfrust_glyph_name(font_id: number, glyph_id: number): string;

/**
 * Return SVG path string (`M...L...Q...C...Z`) for `glyph_id` at current variations (`skrifa`).
 */
export function harfrust_glyph_to_path(font_id: number, glyph_id: number): string;

/**
 * Set OpenType variation coordinates (`{"wght": 700, "wdth": 100}`) on a `harfrust` font.
 */
export function harfrust_set_variations(font_id: number, variations_json: string): void;

/**
 * Shape `text` using the cached `harfrust` font and return a packed `Int32Array`
 * of `[g, cl, ax, ay, dx, dy, ...]` with UTF-16 code-unit cluster offsets.
 */
export function harfrust_shape(font_id: number, text: string, features_str: string, direction: string, script: string, language: string): Int32Array;

export function init(): void;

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
 */
export function init_ydoc_from_state(state_update: Uint8Array): void;

/**
 * Inspect a previously compiled debug font by stable hash and return compact
 * deterministic JSON values in the same order as the requested paths.
 */
export function inspect_debug_cached_font(font_hash: string, request_json: string): string;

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
 */
export function interpolate_glyph(glyph_name: string, location_json: string, extrapolate: boolean, root_layer_ids_json: string): string;

export function is_shared_memory_unified_mode(): boolean;

/**
 * List the immediate children beneath a supported binary-font collection path.
 */
export function list_debug_cached_font_children(font_hash: string, request_json: string): string;

/**
 * Loads designspace glyphs from their `.glif` files alone, across all
 * masters. Only layers and codepoints are meaningful. Returns a JSON array of
 * babelfont glyphs.
 */
export function load_designspace_glyphs(document: string, layout_entries_json: string, glifs_json: string, glyph_names_json: string): string;

/**
 * Loads `.glyphspackage` glyphs from their glyph files alone, with the font
 * context of the package's `fontinfo.plist`.
 *
 * Returns `{ "glyphs": [babelfont glyph], "kernGroups": { name: [first, second] } }`,
 * the kerning groups each glyph's file puts it in (`null` for none).
 */
export function load_glyphspackage_glyphs(fontinfo: string, glyph_files_json: string): string;

/**
 * Loads UFO glyphs from their `.glif` files alone, with layers assigned to
 * the master `master_id`. Only layers and codepoints are meaningful; the
 * rest of a UFO glyph lives in its `lib.plist`. Returns a JSON array of
 * babelfont glyphs.
 */
export function load_ufo_glyphs(layout_entries_json: string, glifs_json: string, glyph_names_json: string, master_id: string): string;

/**
 * Merge `font-core` metadata + seeded glyph shards into the existing complete
 * `FONT_CACHE` (used for local sparse opens so untouched local glyphs remain
 * resident for compilation, overview rendering, and local save).
 */
export function merge_ydoc_set_into_font_cache(): void;

export function open_font_file(filename: string, contents: any): string;

/**
 * Zero-monolithic-JSON local sparse open: parses the source ONCE into
 * `FONT_CACHE`, populates `CANONICAL_GLYPH_INDEX_CACHE` & feature caches,
 * and returns only `{ coreFontJson, glyphOrder, glyphCatalog }` (no drawings).
 */
export function open_font_file_sparse(filename: string, contents: any): string;

export function patch_seeded_glyph_shards_into_font_cache(glyph_ids_json: string): void;

/**
 * Prime the committed-state debug layout-closure cache on a lane isolated
 * from the normal editing compile's last-closure pointer.
 */
export function prime_debug_layout_closure_cache(glyph_names_json: string): number;

/**
 * Prime Rust layout-closure cache and mark it as the current closure subset.
 * Returns number of glyphs in the resolved closure subset.
 */
export function prime_layout_closure_cache(font_revision: string, glyph_names_json: string): number;

/**
 * Prime the transient live-drag preview layout-closure cache.
 */
export function prime_preview_layout_closure_cache(font_revision: string, glyph_names_json: string): number;

export function rebuild_caches_from_ydoc_set(): void;

export function refine_layer_snapshots_yjs(base_update: Uint8Array, overrides_json: string, base_document_updates: any): any;

export function reinterpolate_layer_yjs(glyph_name: string, layer_id: string): any;

export function reinterpolate_master_layers_yjs(master_id: string): any;

export function remove_masters_yjs(master_ids_json: string): any;

export function reset_ydoc_set(): void;

/**
 * Reset Y.Doc state without clearing `FONT_CACHE`, so a local sparse open can
 * bind `font-core` + initial working-set shards while keeping all untouched
 * local glyphs resident in `FONT_CACHE`.
 */
export function reset_ydoc_set_preserving_font_cache(): void;

/**
 * Serialize the worker's complete cached `FONT_CACHE` directly as a Glyphs 3
 * source file (zero JS→Rust monolithic JSON round-trip).
 */
export function save_cached_font_as_glyphs(): string;

/**
 * Serialize the worker's complete cached `FONT_CACHE` as a Glyphs source file
 * in the requested format version (`3` or `4`), without mutating `FONT_CACHE`.
 */
export function save_cached_font_as_glyphs_with_version(version: number): string;

/**
 * Serialize the worker's complete cached `FONT_CACHE` as folder source entries
 * (`"ufo"`, `"glyphspackage"`, or `"designspace"`) without JS→Rust JSON transfer.
 */
export function save_cached_font_source_entries(format: string, request_json: string): string;

/**
 * Serialize a babelfont JSON string as a Glyphs 3 source file.
 *
 * Input: a babelfont JSON string (as produced by `open_font_file`).
 * Output: the textual contents of a `.glyphs` file.
 */
export function save_font_as_glyphs(babelfont_json: string): string;

export function save_font_source_entries(format: string, babelfont_json: string, request_json: string): string;

/**
 * Seed the Rust Y.Doc from a full Yjs binary state (v1 encoding) without
 * rebuilding all caches. Called immediately after `openFont` so that
 * subsequent `apply_yjs_update` calls have a baseline Y.Doc, while the
 * heavy `store_font` cache population (FeatureFile, FONT_CACHE, …) already
 * happened in the `openFont` worker handler.
 */
export function seed_ydoc(state_update: Uint8Array): void;

export function seed_ydoc_document(document_id: string, state_update: Uint8Array): void;

export function set_compile_feature_overlay(text: string): void;

/**
 * Configure the maximum total size of the dedicated debug compiled-font bytes
 * cache. The caller should pass one eighth of the app memory budget.
 */
export function set_debug_font_cache_max_bytes(max_bytes: number): void;

/**
 * Set transient live-drag / keyboard-burst kerning pair overrides without
 * mutating Y.Doc or invalidating authoritative font caches.
 */
export function set_preview_kerning_overlay(entries_json: string): string;

export function set_shared_memory_unified_mode(enabled: boolean): void;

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
 */
export function store_font(babelfont_json: string): void;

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
 */
export function sync_shared_font_on_worker(changed_glyphs_json: string, meta_changed: boolean): string;

/**
 * The glyphs that changed `.glif` files of a UFO belong to, with every
 * `.glif` file of each glyph across layers.
 *
 * `layout_entries_json` is the UFO's `layercontents.plist` and
 * `contents.plist` files by path, `paths_json` the changed paths relative to
 * the UFO. Returns `{ "glyphs": { name: [path] }, "unknown": [path] }`, where
 * `unknown` lists paths that are not a known glyph's file.
 */
export function ufo_glyph_files_for_paths(layout_entries_json: string, paths_json: string): string;

/**
 * Drop unloaded `glyph:<id>` shards from the worker's Y.Doc store and caches
 * when JS sparse residency unloads clean or deleted glyph documents.
 * Returns the number of glyph shards that were present and removed.
 */
export function unload_ydoc_documents(document_ids_json: string): number;

export function validate_feature_source_with_full_filter_pipeline(options: any): void;

/**
 * Get version information
 */
export function version(): string;

export function ydoc_build_drawing_diff_delta(drawing_json: string, base_json: string | null | undefined, drawing_id: string, preserve_omitted: boolean, include_old: boolean): string | undefined;

/**
 * Decode a compact `GeometryTopology` string back to JSON using
 * `counterpunch_core::drawing_geometry`.
 */
export function ydoc_decode_geometry_topology(raw: string): string;

export function ydoc_drawing_to_prelim_json(drawing_json: string): string;

/**
 * Encode a `GeometryTopology` JSON string into its canonical compact string
 * representation using `counterpunch_core::drawing_geometry`.
 */
export function ydoc_encode_geometry_topology(topology_json: string): string;

/**
 * Batch-hydrate local sparse glyphs directly in Rust:
 * 1. Encodes each glyph into a Counterpunch-compliant Yjs v1 shard via `yrs`
 *    (stamping stable node/shape/anchor/guide IDs in place).
 * 2. Upserts each hydrated glyph directly into `DOC_STORE[handle]` in O(1)
 *    (zero JS `_patchGlyphFromYDoc` round-trips, zero JS `Y.Doc` allocations).
 * 3. Returns packed `[count: u32 LE, (idLen: u32 LE, idUtf8, bytesLen: u32 LE, bytes)...]`.
 */
export function ydoc_hydrate_local_glyphs_batch(handle: number, items_json: string, client_id_base: number): Uint8Array;

/**
 * Lock-free shared-memory hydration: reads requested glyphs directly from the
 * worker's `SHARED_WORKER_FONT` (`ArcSwapOption<babelfont::Font>`) on the main
 * thread, encodes each to Counterpunch Yjs v1 shard bytes via `yrs`, upserts
 * into `DOC_STORE[handle]`, and returns packed `{ glyphId, bytes }`.
 * Returns an empty `Vec` if `SHARED_WORKER_FONT` is not populated.
 */
export function ydoc_hydrate_local_glyphs_from_shared_worker(handle: number, pairs_json: string, client_id_base: number): Uint8Array;

/**
 * Reconstruct flat Babelfont `shapes` JSON from `(topology, positions, shapeData)`.
 */
export function ydoc_reconstruct_shapes_from_geometry(topology_json: string, positions_json: string, shape_data_json: string): string;

/**
 * Split flat Babelfont `shapes` JSON into `{ topology, positions, shapeData }`
 * using `counterpunch_core::drawing_geometry::split_shapes_for_ydoc`.
 */
export function ydoc_split_shapes_for_ydoc(shapes_json: string): string;

export function ydoc_value_to_prelim_json(value_json: string): string;

export function yjs_assert_complete_glyph_state(update: Uint8Array, document_id: string): void;

export function yjs_assert_encodable_state(bytes: Uint8Array, document_id: string): void;

export function yjs_clear_all_broken_documents(): void;

export function yjs_clear_broken_document(document_id: string): void;

export function yjs_count_encoded_structs(update: Uint8Array): number;

export function yjs_decode_state_vector_json(sv_bytes: Uint8Array): string;

export function yjs_diff_update(update: Uint8Array, state_vector: Uint8Array): Uint8Array;

export function yjs_empty_doc_state(): Uint8Array;

export function yjs_encode_state_vector_from_update(update: Uint8Array): Uint8Array;

export function yjs_ensure_core_has_glyphs_map(update: Uint8Array): Uint8Array;

export function yjs_extract_root_map_string_values_json(update: Uint8Array, map_name: string, key_name: string): string;

export function yjs_inspect_update_json(update: Uint8Array): string;

export function yjs_is_complete_document_state(update: Uint8Array, document_id: string): boolean;

export function yjs_list_broken_documents_json(): string;

export function yjs_merge_updates(updates: Array<any>): Uint8Array;

export function yjs_split_update(update: Uint8Array, target_bytes: number, max_bytes: number): any;

export function yrs_array_delete(handle: number, arr_id: number, index: number, len: number): void;

/**
 * Diff a `YrsArray` in place against a JSON array using LCS (`counterpunch_core::ydoc_write::diff_json_array`).
 */
export function yrs_array_diff_json(handle: number, array_id: number, items_json: string): void;

/**
 * Read a `YrsArray` using canonical `fromYType` semantics (`counterpunch_core::ydoc_read::from_yval`).
 */
export function yrs_array_from_ytype(handle: number, array_id: number): string;

export function yrs_array_get(handle: number, arr_id: number, index: number): any;

export function yrs_array_insert_new_array(handle: number, arr_id: number, index: number): number;

export function yrs_array_insert_new_map(handle: number, arr_id: number, index: number): number;

export function yrs_array_insert_new_text(handle: number, arr_id: number, index: number, initial: string): number;

export function yrs_array_insert_primitive(handle: number, arr_id: number, index: number, value: any): void;

export function yrs_array_len(handle: number, arr_id: number): number;

export function yrs_doc_apply_update_v1(handle: number, update: Uint8Array): void;

export function yrs_doc_apply_update_with_integrity(handle: number, update: Uint8Array, document_id: string): void;

export function yrs_doc_assert_encodable(handle: number, document_id: string): void;

export function yrs_doc_begin_txn(handle: number): void;

export function yrs_doc_classify_unsent_row_json(handle: number, update: Uint8Array, document_id: string): string;

export function yrs_doc_client_id(handle: number): number;

export function yrs_doc_create(client_id: number | null | undefined, skip_gc: boolean): number;

export function yrs_doc_destroy(handle: number): boolean;

export function yrs_doc_encode_diff_v1(handle: number, state_vector: Uint8Array): Uint8Array;

export function yrs_doc_encode_snapshot_v1(handle: number): Uint8Array;

export function yrs_doc_encode_state_v1(handle: number): Uint8Array;

export function yrs_doc_encode_state_vector_v1(handle: number): Uint8Array;

export function yrs_doc_end_txn(handle: number): Uint8Array;

export function yrs_doc_get_array_ref(handle: number, name: string): number;

export function yrs_doc_get_map_ref(handle: number, name: string): number;

export function yrs_doc_get_state_clock(handle: number, client_id: number): number;

export function yrs_doc_get_text_ref(handle: number, name: string): number;

export function yrs_doc_has_deleted_map_key(handle: number, root_map_name: string, key: string): boolean;

export function yrs_doc_has_deletions(handle: number): boolean;

export function yrs_doc_has_no_pending_state(handle: number): boolean;

export function yrs_doc_is_untouched_seed_entry(handle: number, root_map_name: string, key: string, seed_client: number, seed_clock: number): boolean;

export function yrs_doc_is_update_noop(handle: number, update: Uint8Array): boolean;

export function yrs_doc_keys_changed_since_snapshot_json(handle: number, root_map_name: string, snapshot: Uint8Array): string;

export function yrs_doc_struct_count(handle: number): number;

export function yrs_doc_take_last_sync_revisions_json(handle: number): string;

export function yrs_doc_unsent_row_is_integrated(handle: number, update: Uint8Array): boolean;

/**
 * Read a `font` root `YrsMap` back into full Babelfont Font JSON (`yDocToJson`).
 */
export function yrs_font_map_to_json(handle: number, font_map_id: number): string;

export function yrs_map_apply_drawing_delta(handle: number, map_id: number, glyph_name: string, drawing_id: string, data_json: string): string;

export function yrs_map_apply_indexed_array(handle: number, map_id: number, array_key: string, items_json: string): string;

/**
 * Assert normalized drawing geometry completeness directly on a `YrsMap` inside `YRS_DOC_ARENA`.
 */
export function yrs_map_assert_drawing_geometry_complete(handle: number, map_id: number): void;

export function yrs_map_clear(handle: number, map_id: number): void;

export function yrs_map_delete(handle: number, map_id: number, key: string): void;

export function yrs_map_delete_path(handle: number, map_id: number, path_json: string): void;

/**
 * Populate a glyph `YrsMap` from Babelfont glyph JSON (`fillGlyphYMap`).
 */
export function yrs_map_fill_glyph(handle: number, map_id: number, glyph_json: string): void;

/**
 * Read a drawing `YrsMap` back into flat Babelfont drawing JSON (`fromYDrawing`).
 */
export function yrs_map_from_ydrawing(handle: number, map_id: number, glyph_name?: string | null): string;

/**
 * Read a `YrsMap` using canonical `fromYType` semantics (`counterpunch_core::ydoc_read::from_ymap`).
 */
export function yrs_map_from_ytype(handle: number, map_id: number, parent_sub: string | null | undefined, is_drawing: boolean, glyph_name?: string | null): string;

export function yrs_map_get(handle: number, map_id: number, key: string): any;

export function yrs_map_get_path(handle: number, map_id: number, path_json: string): string;

export function yrs_map_has(handle: number, map_id: number, key: string): boolean;

export function yrs_map_item_id_json(handle: number, map_id: number, key: string): string | undefined;

/**
 * Populate a font-core `YrsMap` from Babelfont Font JSON (`jsonToCoreFontMap`).
 */
export function yrs_map_json_to_core_font(handle: number, map_id: number, font_json: string): void;

/**
 * Populate a full `font` `YrsMap` from Babelfont Font JSON (`jsonToYDoc`).
 */
export function yrs_map_json_to_ydoc(handle: number, map_id: number, font_json: string): void;

export function yrs_map_keys(handle: number, map_id: number): Array<any>;

export function yrs_map_merge_drawing_delta(handle: number, map_id: number, delta_json: string): string;

/**
 * Read normalized drawing geometry directly from a `YrsMap` inside `YRS_DOC_ARENA`.
 * Returns `None` if the map has no `geometryTopology`.
 */
export function yrs_map_read_drawing_geometry(handle: number, map_id: number): string | undefined;

export function yrs_map_replace_contents(handle: number, map_id: number, record_json: string): void;

/**
 * Write a `YrsMap` entry by diffing/replacing JSON in place using `counterpunch_core::ydoc_write`.
 */
export function yrs_map_replace_json_entry(handle: number, map_id: number, key: string, value_json: string): void;

export function yrs_map_set_json(handle: number, map_id: number, key: string, value_json: string): void;

export function yrs_map_set_new_array(handle: number, map_id: number, key: string): number;

export function yrs_map_set_new_map(handle: number, map_id: number, key: string): number;

export function yrs_map_set_new_text(handle: number, map_id: number, key: string, initial: string): number;

export function yrs_map_set_path(handle: number, map_id: number, path_json: string, value_json: string, has_value: boolean, insert: boolean): string;

export function yrs_map_set_primitive(handle: number, map_id: number, key: string, value: any): void;

export function yrs_map_size(handle: number, map_id: number): number;

export function yrs_map_stabilize_indexed_path(handle: number, map_id: number, path_json: string): string;

export function yrs_map_to_prelim_json(handle: number, map_id: number): string;

export function yrs_map_write_drawing_format_specific(handle: number, map_id: number, value_json: string): boolean;

/**
 * Write normalized drawing geometry directly into a `YrsMap` inside `YRS_DOC_ARENA`.
 */
export function yrs_map_write_drawing_geometry(handle: number, map_id: number, shapes_json: string): void;

export function yrs_read_indexed_pair_ids(handle: number, by_id_ref: number, order_ref: number, array_key: string): string;

/**
 * Read live deduplicated IDs of a keyed pair (`*ById` + `*Order`).
 */
export function yrs_read_live_indexed_pair_ids(handle: number, by_id_map_id: number, order_array_id: number, array_key: string): string;

export function yrs_ref_array_to_json(handle: number, arr_id: number): string;

export function yrs_ref_map_to_json(handle: number, map_id: number): string;

export function yrs_text_delete(handle: number, text_id: number, index: number, len: number): void;

export function yrs_text_insert(handle: number, text_id: number, index: number, chunk: string): void;

export function yrs_text_len(handle: number, text_id: number): number;

export function yrs_text_to_string(handle: number, text_id: number): string;

export type InitInput = RequestInfo | URL | Response | BufferSource | WebAssembly.Module;

export interface InitOutput {
    readonly adopt_preview_layout_closure_from_last: () => number;
    readonly apply_preview_layer_overlay: (a: number, b: number, c: number, d: number) => [number, number, number, number];
    readonly apply_shared_preview_layer_overlay: (a: number, b: number, c: number, d: number) => [number, number, number, number];
    readonly apply_yjs_update: (a: number, b: number, c: number, d: number) => [number, number, number, number];
    readonly boolean_op_paths: (a: number, b: number, c: number, d: number) => [number, number, number, number];
    readonly clear_font_cache: () => void;
    readonly clear_preview_kerning_overlay: () => void;
    readonly clear_preview_layer_overlay: () => void;
    readonly close_layout_from_fea: (a: number, b: number, c: number, d: number, e: number, f: number) => [number, number, number, number];
    readonly compile_babelfont: (a: number, b: number, c: any) => [number, number, number, number];
    readonly compile_cached_font: (a: any) => [number, number, number, number];
    readonly compile_cached_font_from_last_layout_closure: (a: any) => [number, number, number, number];
    readonly compile_cached_font_to_debug_hash: (a: any) => [number, number, number, number];
    readonly compile_debug_cached_font_from_last_layout_closure: (a: any) => [number, number, number, number];
    readonly compile_preview_cached_font_from_last_layout_closure: (a: any) => [number, number, number, number];
    readonly designspace_glyph_files_for_paths: (a: number, b: number, c: number, d: number, e: number, f: number) => [number, number, number, number];
    readonly designspace_source_files: (a: number, b: number) => [number, number, number, number];
    readonly dump_layer_state_json: (a: number, b: number) => [number, number, number, number];
    readonly dump_worker_cache_state_json: () => [number, number, number, number];
    readonly export_cached_font_as_babelfont_json: () => [number, number, number, number];
    readonly filtered_boolean_fingerprints: (a: number, b: number) => [number, number, number];
    readonly get_cache_memory_stats: () => [number, number, number, number];
    readonly get_debug_cached_font_bytes: (a: number, b: number) => [number, number, number, number];
    readonly get_glyphs_json_batch: (a: number, b: number) => [number, number, number, number];
    readonly get_glyphs_outlines: (a: number, b: number, c: number, d: number, e: number) => [number, number, number, number];
    readonly get_glyphs_overview_binary: (a: number, b: number, c: number, d: number) => [number, number, number, number];
    readonly get_layout_closure: (a: number, b: number) => [number, number, number, number];
    readonly init: () => void;
    readonly init_ydoc_from_state: (a: number, b: number) => [number, number];
    readonly inspect_debug_cached_font: (a: number, b: number, c: number, d: number) => [number, number, number, number];
    readonly interpolate_glyph: (a: number, b: number, c: number, d: number, e: number, f: number, g: number) => [number, number, number, number];
    readonly list_debug_cached_font_children: (a: number, b: number, c: number, d: number) => [number, number, number, number];
    readonly load_designspace_glyphs: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number) => [number, number, number, number];
    readonly load_glyphspackage_glyphs: (a: number, b: number, c: number, d: number) => [number, number, number, number];
    readonly load_ufo_glyphs: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number) => [number, number, number, number];
    readonly merge_ydoc_set_into_font_cache: () => [number, number];
    readonly open_font_file: (a: number, b: number, c: any) => [number, number, number, number];
    readonly open_font_file_sparse: (a: number, b: number, c: any) => [number, number, number, number];
    readonly patch_seeded_glyph_shards_into_font_cache: (a: number, b: number) => [number, number];
    readonly prime_debug_layout_closure_cache: (a: number, b: number) => [number, number, number];
    readonly prime_layout_closure_cache: (a: number, b: number, c: number, d: number) => [number, number, number];
    readonly prime_preview_layout_closure_cache: (a: number, b: number, c: number, d: number) => [number, number, number];
    readonly rebuild_caches_from_ydoc_set: () => [number, number];
    readonly reset_ydoc_set: () => void;
    readonly reset_ydoc_set_preserving_font_cache: () => void;
    readonly save_cached_font_as_glyphs: () => [number, number, number, number];
    readonly save_cached_font_as_glyphs_with_version: (a: number) => [number, number, number, number];
    readonly save_cached_font_source_entries: (a: number, b: number, c: number, d: number) => [number, number, number, number];
    readonly save_font_as_glyphs: (a: number, b: number) => [number, number, number, number];
    readonly save_font_source_entries: (a: number, b: number, c: number, d: number, e: number, f: number) => [number, number, number, number];
    readonly seed_ydoc: (a: number, b: number) => [number, number];
    readonly seed_ydoc_document: (a: number, b: number, c: number, d: number) => [number, number];
    readonly set_compile_feature_overlay: (a: number, b: number) => void;
    readonly set_debug_font_cache_max_bytes: (a: number) => void;
    readonly set_preview_kerning_overlay: (a: number, b: number) => [number, number, number, number];
    readonly store_font: (a: number, b: number) => [number, number];
    readonly sync_shared_font_on_worker: (a: number, b: number, c: number) => [number, number, number, number];
    readonly ufo_glyph_files_for_paths: (a: number, b: number, c: number, d: number) => [number, number, number, number];
    readonly unload_ydoc_documents: (a: number, b: number) => [number, number, number];
    readonly validate_feature_source_with_full_filter_pipeline: (a: any) => [number, number];
    readonly version: () => [number, number];
    readonly core_analyze_opentype_code: (a: number, b: number) => [number, number, number, number];
    readonly core_collect_feature_lines_referencing_deleted_glyphs: (a: number, b: number, c: number, d: number) => [number, number, number, number];
    readonly core_comment_out_feature_lines_referencing_deleted_glyphs: (a: number, b: number, c: number, d: number) => [number, number, number, number];
    readonly core_compute_drawing_fingerprint: (a: number, b: number) => [number, number, number, number];
    readonly core_count_deleted_glyph_tokens_in_feature_code: (a: number, b: number, c: number, d: number) => [number, number, number];
    readonly core_extend_axes_for_designspace_location: (a: number, b: number, c: number, d: number) => [number, number, number, number];
    readonly core_feature_code_references_deleted_glyph: (a: number, b: number, c: number, d: number) => [number, number, number];
    readonly core_intersect_paths_with_line: (a: number, b: number, c: number, d: number, e: number, f: number) => [number, number, number, number];
    readonly core_join_cubics: (a: number, b: number, c: number, d: number, e: number) => [number, number, number, number];
    readonly core_parse_metrics_key: (a: number, b: number, c: number, d: number) => [number, number, number, number];
    readonly core_paths_bounds: (a: number, b: number) => [number, number, number, number];
    readonly core_strip_deleted_glyph_tokens_from_class_code: (a: number, b: number, c: number, d: number) => [number, number, number, number];
    readonly core_svg_path_bounds: (a: number, b: number) => [number, number, number, number];
    readonly doc_anchor_get_x: (a: number, b: number, c: number, d: number) => number;
    readonly doc_anchor_get_y: (a: number, b: number, c: number, d: number) => number;
    readonly doc_anchor_set_xy: (a: number, b: number, c: number, d: number, e: number, f: number) => number;
    readonly doc_array_len: (a: number, b: number, c: number) => [number, number, number];
    readonly doc_array_push_json: (a: number, b: number, c: number, d: number, e: number) => [number, number, number];
    readonly doc_array_splice_json: (a: number, b: number, c: number, d: number, e: number, f: number, g: number) => [number, number, number, number];
    readonly doc_calculate_outline_compatibility: (a: number, b: number, c: number) => [number, number, number, number];
    readonly doc_close: (a: number) => number;
    readonly doc_collect_component_dependents: (a: number, b: number, c: number) => [number, number, number, number];
    readonly doc_compile: (a: number, b: number, c: number) => [number, number, number, number];
    readonly doc_component_set_translation: (a: number, b: number, c: number, d: number, e: number, f: number) => number;
    readonly doc_convert_matching_manual_components: (a: number, b: number) => [number, number, number, number];
    readonly doc_copy: (a: number) => [number, number, number];
    readonly doc_delete_path: (a: number, b: number, c: number) => [number, number, number];
    readonly doc_drawing_bounds: (a: number, b: number, c: number, d: number) => [number, number];
    readonly doc_drawing_get_width: (a: number, b: number, c: number) => number;
    readonly doc_drawing_horizontal_slice_bounds: (a: number, b: number, c: number, d: number) => [number, number, number, number];
    readonly doc_drawing_lsb: (a: number, b: number, c: number) => number;
    readonly doc_drawing_path_indices: (a: number, b: number, c: number) => [number, number];
    readonly doc_drawing_rsb: (a: number, b: number, c: number) => number;
    readonly doc_drawing_set_width: (a: number, b: number, c: number, d: number) => number;
    readonly doc_get_automatic_component_target_anchor_options: (a: number, b: number, c: number, d: number) => [number, number, number, number];
    readonly doc_get_automatic_composition_layout: (a: number, b: number, c: number, d: number) => [number, number, number, number];
    readonly doc_get_f64: (a: number, b: number, c: number) => [number, number, number];
    readonly doc_get_path_json: (a: number, b: number, c: number) => [number, number, number, number];
    readonly doc_get_str: (a: number, b: number, c: number) => [number, number, number];
    readonly doc_glyph_count: (a: number) => number;
    readonly doc_glyph_drawing_indices: (a: number, b: number) => [number, number];
    readonly doc_glyph_index_by_name: (a: number, b: number, c: number) => number;
    readonly doc_glyph_names_json: (a: number) => [number, number, number, number];
    readonly doc_has_path: (a: number, b: number, c: number) => [number, number, number];
    readonly doc_memory_diagnostics: (a: number) => [number, number, number, number];
    readonly doc_move_anchor_and_cascade: (a: number, b: number, c: number, d: number, e: number, f: number, g: number) => [number, number, number, number];
    readonly doc_move_node_and_cascade: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number) => [number, number, number, number];
    readonly doc_node_count: (a: number, b: number, c: number, d: number) => number;
    readonly doc_node_get_x: (a: number, b: number, c: number, d: number, e: number) => number;
    readonly doc_node_get_y: (a: number, b: number, c: number, d: number, e: number) => number;
    readonly doc_node_set_xy: (a: number, b: number, c: number, d: number, e: number, f: number, g: number) => number;
    readonly doc_object_keys_json: (a: number, b: number, c: number) => [number, number, number, number];
    readonly doc_open_json: (a: number, b: number) => [number, number, number];
    readonly doc_parse_metrics_key: (a: number, b: number) => [number, number, number, number];
    readonly doc_path_collapse_segment: (a: number, b: number, c: number, d: number, e: number) => [number, number, number];
    readonly doc_path_curve_segment: (a: number, b: number, c: number, d: number, e: number) => [number, number, number];
    readonly doc_path_delete_keeping_shape: (a: number, b: number, c: number, d: number, e: number, f: number, g: number) => [number, number, number];
    readonly doc_path_insert_node: (a: number, b: number, c: number, d: number, e: number, f: number) => [number, number, number];
    readonly doc_path_reverse: (a: number, b: number, c: number, d: number) => [number, number, number];
    readonly doc_preflight_delete_glyphs: (a: number, b: number, c: number) => [number, number, number, number];
    readonly doc_preflight_manual_component_conversion: (a: number) => [number, number, number, number];
    readonly doc_publish_shared_active_font: (a: number, b: number) => [number, number, number];
    readonly doc_publish_shared_active_font_delta: (a: number, b: number, c: number, d: number) => [number, number, number];
    readonly doc_publish_shared_preview_glyphs: (a: number, b: number, c: number) => [number, number, number];
    readonly doc_recompose_cascade: (a: number, b: number, c: number, d: number, e: number, f: number) => [number, number, number, number];
    readonly doc_recompose_cascade_ex: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: number, k: number, l: number, m: number) => [number, number, number, number];
    readonly doc_recompose_cascade_with_diff: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: number, k: number, l: number, m: number) => [number, number, number, number];
    readonly doc_recompose_for_kerning_group_membership: (a: number, b: number, c: number, d: number) => [number, number, number, number];
    readonly doc_recompose_for_kerning_group_membership_with_diff: (a: number, b: number, c: number, d: number) => [number, number, number, number];
    readonly doc_recompose_for_kerning_pair: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number) => [number, number, number, number];
    readonly doc_recompose_for_kerning_pair_with_diff: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number) => [number, number, number, number];
    readonly doc_resolve_ltr_kerning: (a: number, b: number, c: number, d: number, e: number, f: number, g: number) => number;
    readonly doc_revision: (a: number) => number;
    readonly doc_set_f64: (a: number, b: number, c: number, d: number) => [number, number, number];
    readonly doc_set_lsb_and_cascade: (a: number, b: number, c: number, d: number, e: number) => [number, number, number, number];
    readonly doc_set_path_json: (a: number, b: number, c: number, d: number, e: number) => [number, number, number];
    readonly doc_set_rsb_and_cascade: (a: number, b: number, c: number, d: number, e: number) => [number, number, number, number];
    readonly doc_set_width_and_cascade: (a: number, b: number, c: number, d: number, e: number) => [number, number, number, number];
    readonly doc_shape: (a: number, b: number, c: number, d: number, e: number, f: number, g: number) => [number, number, number, number];
    readonly doc_to_json: (a: number) => [number, number, number, number];
    readonly doc_value_kind: (a: number, b: number, c: number) => [number, number, number];
    readonly get_font_axes: (a: number, b: number) => [number, number, number, number];
    readonly get_font_features_with_tables: (a: number, b: number) => [number, number, number, number];
    readonly get_glyph_name: (a: number, b: number, c: number) => [number, number, number, number];
    readonly get_glyph_order: (a: number, b: number) => [number, number, number, number];
    readonly get_stylistic_set_names: (a: number, b: number) => [number, number, number, number];
    readonly harfrust_create_font: (a: number, b: number) => [number, number, number];
    readonly harfrust_destroy_font: (a: number) => void;
    readonly harfrust_glyph_h_advance: (a: number, b: number) => number;
    readonly harfrust_glyph_name: (a: number, b: number) => [number, number];
    readonly harfrust_glyph_to_path: (a: number, b: number) => [number, number];
    readonly harfrust_set_variations: (a: number, b: number, c: number) => [number, number];
    readonly harfrust_shape: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: number, k: number) => [number, number, number, number];
    readonly is_shared_memory_unified_mode: () => number;
    readonly set_shared_memory_unified_mode: (a: number) => void;
    readonly ydoc_build_drawing_diff_delta: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number) => [number, number, number, number];
    readonly ydoc_decode_geometry_topology: (a: number, b: number) => [number, number, number, number];
    readonly ydoc_drawing_to_prelim_json: (a: number, b: number) => [number, number, number, number];
    readonly ydoc_encode_geometry_topology: (a: number, b: number) => [number, number, number, number];
    readonly ydoc_hydrate_local_glyphs_batch: (a: number, b: number, c: number, d: number) => [number, number, number, number];
    readonly ydoc_hydrate_local_glyphs_from_shared_worker: (a: number, b: number, c: number, d: number) => [number, number, number, number];
    readonly ydoc_reconstruct_shapes_from_geometry: (a: number, b: number, c: number, d: number, e: number, f: number) => [number, number, number, number];
    readonly ydoc_split_shapes_for_ydoc: (a: number, b: number) => [number, number, number, number];
    readonly ydoc_value_to_prelim_json: (a: number, b: number) => [number, number, number, number];
    readonly yjs_assert_complete_glyph_state: (a: number, b: number, c: number, d: number) => [number, number];
    readonly yjs_assert_encodable_state: (a: number, b: number, c: number, d: number) => [number, number];
    readonly yjs_clear_all_broken_documents: () => void;
    readonly yjs_clear_broken_document: (a: number, b: number) => void;
    readonly yjs_count_encoded_structs: (a: number, b: number) => [number, number, number];
    readonly yjs_decode_state_vector_json: (a: number, b: number) => [number, number, number, number];
    readonly yjs_diff_update: (a: number, b: number, c: number, d: number) => [number, number, number, number];
    readonly yjs_empty_doc_state: () => [number, number];
    readonly yjs_encode_state_vector_from_update: (a: number, b: number) => [number, number, number, number];
    readonly yjs_ensure_core_has_glyphs_map: (a: number, b: number) => [number, number, number, number];
    readonly yjs_extract_root_map_string_values_json: (a: number, b: number, c: number, d: number, e: number, f: number) => [number, number, number, number];
    readonly yjs_inspect_update_json: (a: number, b: number) => [number, number, number, number];
    readonly yjs_is_complete_document_state: (a: number, b: number, c: number, d: number) => number;
    readonly yjs_list_broken_documents_json: () => [number, number];
    readonly yjs_merge_updates: (a: any) => [number, number, number, number];
    readonly yjs_split_update: (a: number, b: number, c: number, d: number) => any;
    readonly yrs_array_delete: (a: number, b: number, c: number, d: number) => [number, number];
    readonly yrs_array_diff_json: (a: number, b: number, c: number, d: number) => [number, number];
    readonly yrs_array_from_ytype: (a: number, b: number) => [number, number, number, number];
    readonly yrs_array_get: (a: number, b: number, c: number) => [number, number, number];
    readonly yrs_array_insert_new_array: (a: number, b: number, c: number) => [number, number, number];
    readonly yrs_array_insert_new_map: (a: number, b: number, c: number) => [number, number, number];
    readonly yrs_array_insert_new_text: (a: number, b: number, c: number, d: number, e: number) => [number, number, number];
    readonly yrs_array_insert_primitive: (a: number, b: number, c: number, d: any) => [number, number];
    readonly yrs_array_len: (a: number, b: number) => [number, number, number];
    readonly yrs_doc_apply_update_v1: (a: number, b: number, c: number) => [number, number];
    readonly yrs_doc_apply_update_with_integrity: (a: number, b: number, c: number, d: number, e: number) => [number, number];
    readonly yrs_doc_assert_encodable: (a: number, b: number, c: number) => [number, number];
    readonly yrs_doc_begin_txn: (a: number) => [number, number];
    readonly yrs_doc_classify_unsent_row_json: (a: number, b: number, c: number, d: number, e: number) => [number, number, number, number];
    readonly yrs_doc_client_id: (a: number) => [number, number, number];
    readonly yrs_doc_create: (a: number, b: number, c: number) => number;
    readonly yrs_doc_destroy: (a: number) => number;
    readonly yrs_doc_encode_diff_v1: (a: number, b: number, c: number) => [number, number, number, number];
    readonly yrs_doc_encode_snapshot_v1: (a: number) => [number, number, number, number];
    readonly yrs_doc_encode_state_v1: (a: number) => [number, number, number, number];
    readonly yrs_doc_encode_state_vector_v1: (a: number) => [number, number, number, number];
    readonly yrs_doc_end_txn: (a: number) => [number, number, number, number];
    readonly yrs_doc_get_array_ref: (a: number, b: number, c: number) => [number, number, number];
    readonly yrs_doc_get_map_ref: (a: number, b: number, c: number) => [number, number, number];
    readonly yrs_doc_get_state_clock: (a: number, b: number) => [number, number, number];
    readonly yrs_doc_get_text_ref: (a: number, b: number, c: number) => [number, number, number];
    readonly yrs_doc_has_deleted_map_key: (a: number, b: number, c: number, d: number, e: number) => [number, number, number];
    readonly yrs_doc_has_deletions: (a: number) => [number, number, number];
    readonly yrs_doc_has_no_pending_state: (a: number) => [number, number, number];
    readonly yrs_doc_is_untouched_seed_entry: (a: number, b: number, c: number, d: number, e: number, f: number, g: number) => [number, number, number];
    readonly yrs_doc_is_update_noop: (a: number, b: number, c: number) => [number, number, number];
    readonly yrs_doc_keys_changed_since_snapshot_json: (a: number, b: number, c: number, d: number, e: number) => [number, number, number, number];
    readonly yrs_doc_struct_count: (a: number) => [number, number, number];
    readonly yrs_doc_take_last_sync_revisions_json: (a: number) => [number, number, number, number];
    readonly yrs_doc_unsent_row_is_integrated: (a: number, b: number, c: number) => [number, number, number];
    readonly yrs_font_map_to_json: (a: number, b: number) => [number, number, number, number];
    readonly yrs_map_apply_drawing_delta: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number) => [number, number, number, number];
    readonly yrs_map_apply_indexed_array: (a: number, b: number, c: number, d: number, e: number, f: number) => [number, number, number, number];
    readonly yrs_map_assert_drawing_geometry_complete: (a: number, b: number) => [number, number];
    readonly yrs_map_clear: (a: number, b: number) => [number, number];
    readonly yrs_map_delete: (a: number, b: number, c: number, d: number) => [number, number];
    readonly yrs_map_delete_path: (a: number, b: number, c: number, d: number) => [number, number];
    readonly yrs_map_fill_glyph: (a: number, b: number, c: number, d: number) => [number, number];
    readonly yrs_map_from_ydrawing: (a: number, b: number, c: number, d: number) => [number, number, number, number];
    readonly yrs_map_from_ytype: (a: number, b: number, c: number, d: number, e: number, f: number, g: number) => [number, number, number, number];
    readonly yrs_map_get: (a: number, b: number, c: number, d: number) => [number, number, number];
    readonly yrs_map_get_path: (a: number, b: number, c: number, d: number) => [number, number, number, number];
    readonly yrs_map_has: (a: number, b: number, c: number, d: number) => [number, number, number];
    readonly yrs_map_item_id_json: (a: number, b: number, c: number, d: number) => [number, number, number, number];
    readonly yrs_map_json_to_core_font: (a: number, b: number, c: number, d: number) => [number, number];
    readonly yrs_map_json_to_ydoc: (a: number, b: number, c: number, d: number) => [number, number];
    readonly yrs_map_keys: (a: number, b: number) => [number, number, number];
    readonly yrs_map_merge_drawing_delta: (a: number, b: number, c: number, d: number) => [number, number, number, number];
    readonly yrs_map_read_drawing_geometry: (a: number, b: number) => [number, number, number, number];
    readonly yrs_map_replace_contents: (a: number, b: number, c: number, d: number) => [number, number];
    readonly yrs_map_replace_json_entry: (a: number, b: number, c: number, d: number, e: number, f: number) => [number, number];
    readonly yrs_map_set_json: (a: number, b: number, c: number, d: number, e: number, f: number) => [number, number];
    readonly yrs_map_set_new_array: (a: number, b: number, c: number, d: number) => [number, number, number];
    readonly yrs_map_set_new_map: (a: number, b: number, c: number, d: number) => [number, number, number];
    readonly yrs_map_set_new_text: (a: number, b: number, c: number, d: number, e: number, f: number) => [number, number, number];
    readonly yrs_map_set_path: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number) => [number, number, number, number];
    readonly yrs_map_set_primitive: (a: number, b: number, c: number, d: number, e: any) => [number, number];
    readonly yrs_map_size: (a: number, b: number) => [number, number, number];
    readonly yrs_map_stabilize_indexed_path: (a: number, b: number, c: number, d: number) => [number, number, number, number];
    readonly yrs_map_to_prelim_json: (a: number, b: number) => [number, number, number, number];
    readonly yrs_map_write_drawing_format_specific: (a: number, b: number, c: number, d: number) => [number, number, number];
    readonly yrs_map_write_drawing_geometry: (a: number, b: number, c: number, d: number) => [number, number];
    readonly yrs_read_indexed_pair_ids: (a: number, b: number, c: number, d: number, e: number) => [number, number, number, number];
    readonly yrs_read_live_indexed_pair_ids: (a: number, b: number, c: number, d: number, e: number) => [number, number, number, number];
    readonly yrs_ref_array_to_json: (a: number, b: number) => [number, number, number, number];
    readonly yrs_ref_map_to_json: (a: number, b: number) => [number, number, number, number];
    readonly yrs_text_delete: (a: number, b: number, c: number, d: number) => [number, number];
    readonly yrs_text_insert: (a: number, b: number, c: number, d: number, e: number) => [number, number];
    readonly yrs_text_len: (a: number, b: number) => [number, number, number];
    readonly yrs_text_to_string: (a: number, b: number) => [number, number, number, number];
    readonly add_axis_with_master_copies_yjs: (a: number, b: number) => [number, number, number];
    readonly add_master_with_interpolated_layers_yjs: (a: number, b: number) => [number, number, number];
    readonly refine_layer_snapshots_yjs: (a: number, b: number, c: number, d: number, e: any) => [number, number, number];
    readonly reinterpolate_layer_yjs: (a: number, b: number, c: number, d: number) => [number, number, number];
    readonly reinterpolate_master_layers_yjs: (a: number, b: number) => [number, number, number];
    readonly remove_masters_yjs: (a: number, b: number) => [number, number, number];
    readonly memory: WebAssembly.Memory;
    readonly __wbindgen_malloc: (a: number, b: number) => number;
    readonly __wbindgen_realloc: (a: number, b: number, c: number, d: number) => number;
    readonly __wbindgen_exn_store: (a: number) => void;
    readonly __externref_table_alloc: () => number;
    readonly __wbindgen_externrefs: WebAssembly.Table;
    readonly __wbindgen_free: (a: number, b: number, c: number) => void;
    readonly __externref_table_dealloc: (a: number) => void;
    readonly __externref_drop_slice: (a: number, b: number) => void;
    readonly __wbindgen_thread_destroy: (a?: number, b?: number, c?: number) => void;
    readonly __wbindgen_start: (a: number) => void;
}

export type SyncInitInput = BufferSource | WebAssembly.Module;

/**
 * Instantiates the given `module`, which can either be bytes or
 * a precompiled `WebAssembly.Module`.
 *
 * @param {{ module: SyncInitInput, memory?: WebAssembly.Memory, thread_stack_size?: number }} module - Passing `SyncInitInput` directly is deprecated.
 * @param {WebAssembly.Memory} memory - Deprecated.
 *
 * @returns {InitOutput}
 */
export function initSync(module: { module: SyncInitInput, memory?: WebAssembly.Memory, thread_stack_size?: number } | SyncInitInput, memory?: WebAssembly.Memory): InitOutput;

/**
 * If `module_or_path` is {RequestInfo} or {URL}, makes a request and
 * for everything else, calls `WebAssembly.instantiate` directly.
 *
 * @param {{ module_or_path: InitInput | Promise<InitInput>, memory?: WebAssembly.Memory, thread_stack_size?: number }} module_or_path - Passing `InitInput` directly is deprecated.
 * @param {WebAssembly.Memory} memory - Deprecated.
 *
 * @returns {Promise<InitOutput>}
 */
export default function __wbg_init (module_or_path?: { module_or_path: InitInput | Promise<InitInput>, memory?: WebAssembly.Memory, thread_stack_size?: number } | InitInput | Promise<InitInput>, memory?: WebAssembly.Memory): Promise<InitOutput>;
