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
 * Legacy function for compatibility
 */
export function compile_glyphs(_glyphs_json: string): Uint8Array;

/**
 * preview layout closure subset.
 */
export function compile_preview_cached_font_from_last_layout_closure(options: any): Uint8Array;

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

export function doc_array_len(handle: number, path_json: string): number;

export function doc_array_push_json(handle: number, path_json: string, value_json: string): number;

export function doc_array_splice_json(handle: number, path_json: string, start: number, delete_count: number, items_json: string): string;

export function doc_close(handle: number): boolean;

export function doc_compile(handle: number, options_json: string): Uint8Array;

export function doc_copy(handle: number): number;

export function doc_delete_path(handle: number, path_json: string): boolean;

export function doc_drawing_bounds(handle: number, glyph_idx: number, layer_idx: number, include_anchors: boolean): Float64Array;

export function doc_drawing_count(handle: number, glyph_idx: number): number;

export function doc_drawing_get_width(handle: number, glyph_idx: number, layer_idx: number): number;

export function doc_drawing_path_indices(handle: number, glyph_idx: number, layer_idx: number): Int32Array;

export function doc_drawing_set_width(handle: number, glyph_idx: number, layer_idx: number, width: number): boolean;

export function doc_get_drawing_render_buffer(handle: number, glyph_idx: number, layer_idx: number): Float64Array;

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

export function doc_node_count(handle: number, glyph_idx: number, layer_idx: number, shape_idx: number): number;

export function doc_node_get_x(handle: number, glyph_idx: number, layer_idx: number, shape_idx: number, node_idx: number): number;

export function doc_node_get_y(handle: number, glyph_idx: number, layer_idx: number, shape_idx: number, node_idx: number): number;

export function doc_node_set_xy(handle: number, glyph_idx: number, layer_idx: number, shape_idx: number, node_idx: number, x: number, y: number): boolean;

export function doc_object_keys_json(handle: number, path_json: string): string;

/**
 * Open a `RustDoc` on the main thread directly from `SHARED_ACTIVE_FONT`
 * (populated by `fontc-worker` during `open_source_font_sparse` / `open_source_font`),
 * sharing every `Arc<babelfont::Glyph>` pointer zero-copy!
 */
export function doc_open_from_shared_active_font(meta_json: string, glyph_ids_json: string): number;

export function doc_open_json(json: string): number;

export function doc_publish_shared(handle: number): void;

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

export function doc_revision(handle: number): number;

export function doc_set_f64(handle: number, path_json: string, value: number): boolean;

export function doc_set_path_json(handle: number, path_json: string, value_json: string): boolean;

export function doc_shape(handle: number, text: string, location_json: string, features_json: string): string;

export function doc_shape_count(handle: number, glyph_idx: number, layer_idx: number): number;

export function doc_shape_is_path(handle: number, glyph_idx: number, layer_idx: number, shape_idx: number): boolean;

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

/**
 * Get variation axes from compiled font bytes
 *
 * Returns a JSON array of axis objects:
 * ```json
 * [
 *   { "tag": "wght", "name": "Weight", "min": 100, "max": 900, "default": 400 },
 *   { "tag": "wdth", "name": "Width", "min": 75, "max": 125, "default": 100 }
 * ]
 * ```
 *
 * # Arguments
 * * `font_bytes` - Compiled TTF/OTF font bytes
 *
 * # Returns
 * * `String` - JSON array of axis objects
 */
export function get_font_axes(font_bytes: Uint8Array): string;

/**
 * Get all available features from compiled font bytes
 *
 * Returns a JSON array of feature tags:
 * ```json
 * ["liga", "kern", "ss01", "ss02", "calt", ...]
 * ```
 *
 * # Arguments
 * * `font_bytes` - Compiled TTF/OTF font bytes
 *
 * # Returns
 * * `String` - JSON array of feature tag strings
 */
export function get_font_features(font_bytes: Uint8Array): string;

export function get_font_features_with_tables(font_bytes: Uint8Array): string;

/**
 * Get glyph name by ID from compiled font bytes
 *
 * # Arguments
 * * `font_bytes` - Compiled TTF/OTF font bytes
 * * `glyph_id` - The glyph ID to look up
 *
 * # Returns
 * * `String` - The glyph name, or ".notdef" if not found
 */
export function get_glyph_name(font_bytes: Uint8Array, glyph_id: number): string;

/**
 * Get glyph order (array of all glyph names) from compiled font bytes
 *
 * # Arguments
 * * `font_bytes` - Compiled TTF/OTF font bytes
 *
 * # Returns
 * * `Vec<String>` - Array of glyph names in glyph order
 */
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

/**
 * Compute layout closure with Rust-side caching keyed by font revision + subset key.
 *
 * Cache key format: `<font_revision>::<canonical_subset_key>`
 * where canonical subset key is sorted+deduplicated input glyph names.
 */
export function get_layout_closure_cached(font_revision: string, glyph_names_json: string): string;

export function get_stylistic_set_names(font_bytes: Uint8Array): string;

/**
 * Register compiled TTF bytes in the `harfrust` font store. Returns a font ID.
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
 * Return SVG path string (`M...L...Q...C...Z`) for `glyph_id` at current variations (`skrifa`).
 */
export function harfrust_glyph_to_path(font_id: number, glyph_id: number): string;

/**
 * Set OpenType variation coordinates (`{"wght": 700, "wdth": 100}`) on a `harfrust` font.
 */
export function harfrust_set_variations(font_id: number, variations_json: string): void;

/**
 * Shape `text` using `harfrust` and return a JSON array of `{g, cl, ax, ay, dx, dy}`
 * matching `harfbuzz.js` `buffer.json()` 100%.
 */
export function harfrust_shape(font_id: number, text: string, features_str: string, direction: string, script: string, language: string): string;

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

export function model_add_anchor(handle: number, glyph_name: string, drawing_id: string, name: string, x: number, y: number): string;

/**
 * Merge a speculative `source_handle` delta into `target_handle` as one atomic batch.
 */
export function model_apply_delta(target_handle: number, source_handle: number): string;

/**
 * Apply a batch of remote Y.Doc glyph upserts/removals directly into `SessionArena`
 * (`track_changes = false`) and republish the shared `Arc<babelfont::Font>` snapshot.
 */
export function model_apply_remote_patch(handle: number, patch_json: string): number;

/**
 * Close and free a `FontHandle` and clear its shared worker slot.
 */
export function model_close_font(handle: number): boolean;

/**
 * Compile a font handle directly on the current thread (used for speculative
 * `font.copy()` compiles in Pyodide/AI trials or single-threaded fallback).
 */
export function model_compile_handle(handle: number, options_json: string): Uint8Array;

/**
 * Compile a font from the lock-free `SHARED_FONT_SLOTS` directly on the
 * compile worker thread with zero JS/JSON serialization.
 */
export function model_compile_shared_handle(handle: number, options_json: string): Uint8Array;

/**
 * O(1) copy-on-write clone of an open font (`FontDelta` layer, `track_changes = false`).
 */
export function model_copy_font(handle: number): number;

/**
 * Fast main-thread subset TTF compile directly from `SessionArena` for live
 * outline previews without worker round-trip overhead.
 */
export function model_fast_ttf_patch(handle: number, subset_glyphs_json: string, skip_features: boolean): Uint8Array;

export function model_get_drawing_lsb(handle: number, glyph_name: string, drawing_id: string): number;

/**
 * Pack a drawing's contours/nodes into a flat `Float64Array` for zero-allocation
 * 60fps canvas rendering:
 * `[pathCount, (closed, nodeCount, (x, y, typeCode, smooth)...), ...]`
 * `typeCode`: 0 = Move, 1 = Line, 2 = OffCurve, 3 = Curve, 4 = QCurve.
 */
export function model_get_drawing_render_buffer(handle: number, glyph_name: string, drawing_id: string): Float64Array;

export function model_get_drawing_rsb(handle: number, glyph_name: string, drawing_id: string): number;

/**
 * Fast summary of top-level font metadata (without serializing glyphs).
 */
export function model_get_font_meta_json(handle: number): string;

export function model_get_glyph_json(handle: number, glyph_name: string): string;

export function model_get_glyph_names(handle: number): string;

export function model_get_plugin_setting(handle: number, plugin_id: string, setting_id: string): string;

/**
 * Read the glyph count of a published shared font slot (callable from any
 * thread attached to the shared `WebAssembly.Memory`).
 */
export function model_get_shared_font_glyph_count(handle: number): number;

export function model_insert_node(handle: number, glyph_name: string, drawing_id: string, shape_index: number, node_index: number, x: number, y: number, nodetype: string, smooth: boolean): string;

/**
 * Open a Babelfont JSON string into the Rust `SessionArena` and publish a
 * lock-free shared snapshot for the compile worker. Returns `FontHandle(u32)`.
 */
export function model_open_font_json(json: string, automatics: boolean): number;

/**
 * Explicitly publish the latest materialized `Arc<babelfont::Font>` for
 * `handle` to the lock-free shared worker slot.
 */
export function model_publish_shared(handle: number): void;

export function model_remove_anchor(handle: number, glyph_name: string, drawing_id: string, anchor_index: number): void;

/**
 * Remove a glyph by name from `SessionArena` without emitting local `ChangeOp`s
 * (used for inbound remote Y.Doc deletions).
 */
export function model_remove_glyph_remote(handle: number, glyph_name: string): boolean;

export function model_remove_node(handle: number, glyph_name: string, drawing_id: string, shape_index: number, node_index: number): void;

export function model_set_drawing_lsb(handle: number, glyph_name: string, drawing_id: string, lsb: number): void;

export function model_set_drawing_rsb(handle: number, glyph_name: string, drawing_id: string, rsb: number): void;

export function model_set_drawing_width(handle: number, glyph_name: string, drawing_id: string, width: number): void;

export function model_set_kerning_pair(handle: number, station_id: string, pair_key: string, value: any): void;

export function model_set_node_position(handle: number, glyph_name: string, drawing_id: string, shape_index: number, node_index: number, x: number, y: number): void;

export function model_set_plugin_setting(handle: number, plugin_id: string, setting_id: string, value_json: string): void;

export function model_shape_font(handle: number, text: string, location_json: string, features_json: string): string;

/**
 * Drain pending `ChangeOp` records emitted by mutations on `handle` as JSON.
 */
export function model_take_change_ops_json(handle: number): string;

/**
 * Serialize a `FontHandle` back to Babelfont JSON.
 */
export function model_to_json(handle: number): string;

export function model_update_anchor(handle: number, glyph_name: string, drawing_id: string, anchor_index: number, name: any, x: any, y: any): void;

/**
 * Upsert a single glyph JSON into `SessionArena` without emitting local `ChangeOp`s
 * (used for sparse hydration and inbound remote Y.Doc updates).
 */
export function model_upsert_glyph_json(handle: number, glyph_json: string): void;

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

export type InitInput = RequestInfo | URL | Response | BufferSource | WebAssembly.Module;

export interface InitOutput {
    readonly adopt_preview_layout_closure_from_last: () => number;
    readonly apply_preview_layer_overlay: (a: number, b: number, c: number, d: number) => [number, number, number, number];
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
    readonly compile_glyphs: (a: number, b: number) => [number, number, number, number];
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
    readonly get_layout_closure_cached: (a: number, b: number, c: number, d: number) => [number, number, number, number];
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
    readonly add_axis_with_master_copies_yjs: (a: number, b: number) => [number, number, number];
    readonly add_master_with_interpolated_layers_yjs: (a: number, b: number) => [number, number, number];
    readonly refine_layer_snapshots_yjs: (a: number, b: number, c: number, d: number, e: any) => [number, number, number];
    readonly reinterpolate_layer_yjs: (a: number, b: number, c: number, d: number) => [number, number, number];
    readonly reinterpolate_master_layers_yjs: (a: number, b: number) => [number, number, number];
    readonly remove_masters_yjs: (a: number, b: number) => [number, number, number];
    readonly get_font_axes: (a: number, b: number) => [number, number, number, number];
    readonly get_font_features: (a: number, b: number) => [number, number, number, number];
    readonly get_font_features_with_tables: (a: number, b: number) => [number, number, number, number];
    readonly get_glyph_name: (a: number, b: number, c: number) => [number, number, number, number];
    readonly get_glyph_order: (a: number, b: number) => [number, number, number, number];
    readonly get_stylistic_set_names: (a: number, b: number) => [number, number, number, number];
    readonly doc_array_len: (a: number, b: number, c: number) => [number, number, number];
    readonly doc_array_push_json: (a: number, b: number, c: number, d: number, e: number) => [number, number, number];
    readonly doc_array_splice_json: (a: number, b: number, c: number, d: number, e: number, f: number, g: number) => [number, number, number, number];
    readonly doc_close: (a: number) => number;
    readonly doc_compile: (a: number, b: number, c: number) => [number, number, number, number];
    readonly doc_copy: (a: number) => [number, number, number];
    readonly doc_delete_path: (a: number, b: number, c: number) => [number, number, number];
    readonly doc_drawing_bounds: (a: number, b: number, c: number, d: number) => [number, number];
    readonly doc_drawing_count: (a: number, b: number) => number;
    readonly doc_drawing_get_width: (a: number, b: number, c: number) => number;
    readonly doc_drawing_path_indices: (a: number, b: number, c: number) => [number, number];
    readonly doc_drawing_set_width: (a: number, b: number, c: number, d: number) => number;
    readonly doc_get_drawing_render_buffer: (a: number, b: number, c: number) => [number, number];
    readonly doc_get_f64: (a: number, b: number, c: number) => [number, number, number];
    readonly doc_get_path_json: (a: number, b: number, c: number) => [number, number, number, number];
    readonly doc_get_str: (a: number, b: number, c: number) => [number, number, number];
    readonly doc_glyph_count: (a: number) => number;
    readonly doc_glyph_drawing_indices: (a: number, b: number) => [number, number];
    readonly doc_glyph_index_by_name: (a: number, b: number, c: number) => number;
    readonly doc_glyph_names_json: (a: number) => [number, number, number, number];
    readonly doc_has_path: (a: number, b: number, c: number) => [number, number, number];
    readonly doc_memory_diagnostics: (a: number) => [number, number, number, number];
    readonly doc_node_count: (a: number, b: number, c: number, d: number) => number;
    readonly doc_node_get_x: (a: number, b: number, c: number, d: number, e: number) => number;
    readonly doc_node_get_y: (a: number, b: number, c: number, d: number, e: number) => number;
    readonly doc_node_set_xy: (a: number, b: number, c: number, d: number, e: number, f: number, g: number) => number;
    readonly doc_object_keys_json: (a: number, b: number, c: number) => [number, number, number, number];
    readonly doc_open_from_shared_active_font: (a: number, b: number, c: number, d: number) => [number, number, number];
    readonly doc_open_json: (a: number, b: number) => [number, number, number];
    readonly doc_publish_shared: (a: number) => [number, number];
    readonly doc_publish_shared_active_font: (a: number, b: number) => [number, number, number];
    readonly doc_publish_shared_active_font_delta: (a: number, b: number, c: number, d: number) => [number, number, number];
    readonly doc_revision: (a: number) => number;
    readonly doc_set_f64: (a: number, b: number, c: number, d: number) => [number, number, number];
    readonly doc_set_path_json: (a: number, b: number, c: number, d: number, e: number) => [number, number, number];
    readonly doc_shape: (a: number, b: number, c: number, d: number, e: number, f: number, g: number) => [number, number, number, number];
    readonly doc_shape_count: (a: number, b: number, c: number) => number;
    readonly doc_shape_is_path: (a: number, b: number, c: number, d: number) => number;
    readonly doc_to_json: (a: number) => [number, number, number, number];
    readonly doc_value_kind: (a: number, b: number, c: number) => [number, number, number];
    readonly harfrust_create_font: (a: number, b: number) => [number, number, number];
    readonly harfrust_destroy_font: (a: number) => void;
    readonly harfrust_glyph_h_advance: (a: number, b: number) => number;
    readonly harfrust_glyph_to_path: (a: number, b: number) => [number, number];
    readonly harfrust_set_variations: (a: number, b: number, c: number) => [number, number];
    readonly harfrust_shape: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: number, k: number) => [number, number, number, number];
    readonly is_shared_memory_unified_mode: () => number;
    readonly model_add_anchor: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number) => [number, number, number, number];
    readonly model_apply_delta: (a: number, b: number) => [number, number, number, number];
    readonly model_apply_remote_patch: (a: number, b: number, c: number) => [number, number, number];
    readonly model_close_font: (a: number) => number;
    readonly model_compile_handle: (a: number, b: number, c: number) => [number, number, number, number];
    readonly model_compile_shared_handle: (a: number, b: number, c: number) => [number, number, number, number];
    readonly model_copy_font: (a: number) => [number, number, number];
    readonly model_fast_ttf_patch: (a: number, b: number, c: number, d: number) => [number, number, number, number];
    readonly model_get_drawing_lsb: (a: number, b: number, c: number, d: number, e: number) => [number, number, number];
    readonly model_get_drawing_render_buffer: (a: number, b: number, c: number, d: number, e: number) => [number, number, number, number];
    readonly model_get_drawing_rsb: (a: number, b: number, c: number, d: number, e: number) => [number, number, number];
    readonly model_get_font_meta_json: (a: number) => [number, number, number, number];
    readonly model_get_glyph_json: (a: number, b: number, c: number) => [number, number, number, number];
    readonly model_get_glyph_names: (a: number) => [number, number, number, number];
    readonly model_get_plugin_setting: (a: number, b: number, c: number, d: number, e: number) => [number, number, number, number];
    readonly model_get_shared_font_glyph_count: (a: number) => number;
    readonly model_insert_node: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: number, k: number, l: number) => [number, number, number, number];
    readonly model_open_font_json: (a: number, b: number, c: number) => [number, number, number];
    readonly model_publish_shared: (a: number) => [number, number];
    readonly model_remove_anchor: (a: number, b: number, c: number, d: number, e: number, f: number) => [number, number];
    readonly model_remove_glyph_remote: (a: number, b: number, c: number) => [number, number, number];
    readonly model_remove_node: (a: number, b: number, c: number, d: number, e: number, f: number, g: number) => [number, number];
    readonly model_set_drawing_lsb: (a: number, b: number, c: number, d: number, e: number, f: number) => [number, number];
    readonly model_set_drawing_rsb: (a: number, b: number, c: number, d: number, e: number, f: number) => [number, number];
    readonly model_set_drawing_width: (a: number, b: number, c: number, d: number, e: number, f: number) => [number, number];
    readonly model_set_kerning_pair: (a: number, b: number, c: number, d: number, e: number, f: any) => [number, number];
    readonly model_set_node_position: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number) => [number, number];
    readonly model_set_plugin_setting: (a: number, b: number, c: number, d: number, e: number, f: number, g: number) => [number, number];
    readonly model_shape_font: (a: number, b: number, c: number, d: number, e: number, f: number, g: number) => [number, number, number, number];
    readonly model_take_change_ops_json: (a: number) => [number, number, number, number];
    readonly model_to_json: (a: number) => [number, number, number, number];
    readonly model_update_anchor: (a: number, b: number, c: number, d: number, e: number, f: number, g: any, h: any, i: any) => [number, number];
    readonly model_upsert_glyph_json: (a: number, b: number, c: number) => [number, number];
    readonly set_shared_memory_unified_mode: (a: number) => void;
    readonly ydoc_hydrate_local_glyphs_batch: (a: number, b: number, c: number, d: number) => [number, number, number, number];
    readonly ydoc_hydrate_local_glyphs_from_shared_worker: (a: number, b: number, c: number, d: number) => [number, number, number, number];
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
