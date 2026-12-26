# Multiple Kerning Groups per Glyph — Implementation Plan

Status: **Planned (deferred until single-group kerning refinement is complete).**

## Goal

Allow a glyph to belong to **multiple kerning groups per side** (left / LKG and right / RKG) with **explicit precedence defined by the order of the group definitions** (`first_kern_groups` and `second_kern_groups`), while:

- Keeping **ungrouped glyph–glyph pairs** at the highest precedence (always overriding every group rule, including explicit `0` exceptions).
- Combining cleanly with **Automatic kerning groups** (auto groups act as the fallback layer; users can layer narrower override groups above them without per-glyph metadata).
- Compiling reliably to valid OpenType GPOS `PairPos` tables (including variable fonts, RTL kerning, and live preview compilation).

---

## Core Model & Precedence Rules

### 1. Ordering lives in the group definitions, not on glyphs

- Precedence is defined globally per side by the key order of `first_kern_groups` (RKG in LTR, Second in RTL) and `second_kern_groups` (LKG in LTR, First in RTL).
- Earlier in the list = higher priority. No per-glyph ordering metadata is stored.
- `.babelfont` JSON and `babelfont::Font` (`IndexMap<SmolStr, Vec<SmolStr>>`) already preserve insertion order.

### 2. Resolution precedence for a pair `(g1, g2)`

Let `F = [F1, F2, …]` be `g1`’s groups on its participating side in group-definition order, and `S = [S1, S2, …]` be `g2`’s groups on its participating side in group-definition order.

1. **`(g1, g2)`** — ungrouped glyph–glyph pair *(beats everything, including explicit `0`)*
2. **`(g1, @S1)` → `(g1, @S2)` → …** — glyph–group in `S` order
3. **`(@F1, g2)` → `(@F2, g2)` → …** — group–glyph in `F` order
4. **`(@F, @S)`** — group–group in **first-side-major** order (`(F1, S1) → (F1, S2) → … → (F2, S1) → (F2, S2) → …`)

*(Confirm 2D tie-break before starting: first-side-major vs. combined-rank `rank(F) + rank(S)`.)*

---

## Architecture & Required Changes

### Phase 1 — Compiler support (`babelfont-rs`)

**Why it does not work today:**
- [babelfont-rs/babelfont/src/convertors/fontir/kerning.rs](file:///Users/yanone/Code/Counterpunch/babelfont-rs/babelfont/src/convertors/fontir/kerning.rs#L101-L119) converts `first_kern_groups` and `second_kern_groups` into `BTreeMap<KernGroup, BTreeSet<GlyphName>>` (destroying group order).
- `fontbe` (`fontbe/src/features/kern.rs`) maps each glyph to a single `HashMap<&GlyphName, &KernGroup>` in `BTreeMap` order, silently keeping only the **lexicographically last** group and dropping all others.
- Naïve multi-subtable GPOS `PairPos` Format 2 fails due to OpenType’s Class-0 shadowing trap (first subtable matching `Coverage(g1)` stops lookup evaluation even on `Class2 = 0`), while separate lookups add values cumulatively instead of overriding.

**Solution — Common refinement in `babelfont-rs` (no `fontc` fork needed):**
1. Preserve group definition order through [font.rs](file:///Users/yanone/Code/Counterpunch/babelfont-rs/babelfont/src/font.rs#L526-L567) (`kern_groups_with_rtl_swaps`) and [fontir/kerning.rs](file:///Users/yanone/Code/Counterpunch/babelfont-rs/babelfont/src/convertors/fontir/kerning.rs).
2. In `fontir/kerning.rs`, detect when any glyph belongs to more than one kerned group on a side (fast path skips refinement when groups are already disjoint).
3. Partition glyphs on Side 1 by their ordered tuple of kerned Side 1 groups (and same for Side 2) into **disjoint** refined output classes:
   - Example: `{A, Adieresis}` with signature `[@A]` → `C1_0`; `{Aacute, Agrave}` with signature `[@A_accent, @A]` → `C1_1`.
4. Compute the union of active pairs across all stations so variable-font interpolation works cleanly even when an override group pair exists only on a subset of stations.
5. Resolve every refined `(C1_i, C2_j)` cell (and glyph–class / class–glyph exceptions) at each station using the exact 4-tier precedence rule above. Emit ungrouped glyph–glyph pairs as Format 1 rules so they always precede Format 2 class pairs.
6. Verify all three compile paths automatically inherit this: full export, live subset compile ([subset_compile.rs](file:///Users/yanone/Code/Counterpunch/editor/babelfont-fontc-build/src/subset_compile.rs)), and live kerning GPOS fast-patch (`try_fast_patch_kerning_gpos`).

### Phase 2 — Rust core, WASM bridge, and Cloud Y.Doc sync (`editor`)

1. **Ordered group lookup in Rust & TS:**
   - Stop sorting alphabetically in [metrics.rs:1130](file:///Users/yanone/Code/Counterpunch/editor/counterpunch-core/src/metrics.rs#L1130) (`collect_kern_group_keys`) and [kerning-utils.ts:86](file:///Users/yanone/Code/Counterpunch/editor/webapp/js/kerning-utils.ts#L86) (`collectKerningGroupMemberships`); preserve `IndexMap` / group-definition order.
   - Add Rust helpers in [kerning_groups.rs](file:///Users/yanone/Code/Counterpunch/editor/counterpunch-core/src/kerning_groups.rs) for reordering groups (`reorder_kerning_groups` / `move_kerning_group`) and exposing ordered group names via `doc_store` (avoiding JavaScript’s `Object.keys()` integer-key hoisting for numeric group names like `"0"`).
2. **Update automatic kerning groups & pair cleanup for multi-group membership:**
   - **Per-chip auto status:** Evaluate each group chip independently against the glyph’s automatic composite base or skill default (e.g. `[@A_tall_accent, @A]` shows `@A_tall_accent` as manual and `@A` as dashed `sync` automatic).
   - **Base-to-composite propagation:** When base `A` moves from `@A` to `@A_wide`, replace `@A` → `@A_wide` in place on automatic composites (`[@A_tall_accent, @A]` → `[@A_tall_accent, @A_wide]`) without disturbing extra groups.
   - **Whole-font onboarding:** `FillMissing` skips any glyph that already has ≥ 1 group on that side; `ReplaceAll` replaces all groups with canonical automatic groups and migrates pairs.
   - **`Clean up pairs`:** Evaluate full multi-group resolution before promoting direct pairs or deleting redundant exceptions so an exception shadowing a lower-priority group is never wrongly dropped.
3. **Cloud Y.Doc persistence & backward compatibility:**
   - [ydoc.rs](file:///Users/yanone/Code/Counterpunch/editor/counterpunch-core/src/ydoc.rs#L4191) stores `first_kern_groups` and `second_kern_groups` as unordered `Y.Map`s.
   - Add additive sibling `Y.Array` order keys (`firstKernGroupOrder` / `secondKernGroupOrder`, matching `anchorOrder` / `featureOrder`) so group order syncs deterministically across collaborators.
   - Hydrating legacy rooms without those order arrays falls back cleanly to map order. Add a legacy-room backward-compatibility fixture in `editor/webapp/tests/fixtures/legacy-rooms/` per workspace rules.

### Phase 3 — UI & Kerning Editor (`editor/webapp`)

1. **Property panel ([kerning-group-widget.ts](file:///Users/yanone/Code/Counterpunch/editor/webapp/js/glyph-canvas/kerning-group-widget.ts), [kerning-group-popover.ts](file:///Users/yanone/Code/Counterpunch/editor/webapp/js/glyph-canvas/kerning-group-popover.ts), [glyph-canvas.ts](file:///Users/yanone/Code/Counterpunch/editor/webapp/js/glyph-canvas.ts)):**
   - Re-enable the `+` chip even when a glyph already has one or more groups on that side so users can **add** additional groups (reverting the single-group cap from commit `60426ef97`).
   - Display chips in precedence order: in text mode, bare glyph chip first, then group chips in group-definition order, then `+` (e.g. `Aacute` `[@A_tall_accent]` `[sync @A]` `[+]`).
   - Clicking `+` adds another group (defaults new override groups to the top of the list or above the glyph’s auto group); clicking an existing chip in edit/overview (or right-clicking in text mode) edits/switches/removes/moves that specific group.
   - Support drag-and-drop (and Move higher / Move lower actions in the popover) to reorder groups.
2. **Kerning Editor → Groups ([kerning-editor-dialog.ts](file:///Users/yanone/Code/Counterpunch/editor/webapp/js/kerning-editor-dialog.ts)):**
   - Render `first_kern_groups` and `second_kern_groups` in definition order rather than alphabetical order, with drag handles to sort precedence top-to-bottom (highest priority at the top).

### Phase 4 — External format export policy (`.glyphs` / `.ufo`)

- **`.ufo` / `.designspace`:** UFO3 forbids overlapping `public.kern1.*` / `public.kern2.*` groups ([norad/src/error.rs:387](file:///Users/yanone/Code/Counterpunch/norad/src/error.rs#L387)). Decide whether to flatten overlapping groups via common refinement on UFO export (lossless kerning values, synthesized disjoint group names) or warn the user.
- **`.glyphs`:** Glyphs stores only one `leftKerningGroup` / `rightKerningGroup` string per glyph ([glyphs3.rs:2184](file:///Users/yanone/Code/Counterpunch/babelfont-rs/babelfont/src/convertors/glyphs3.rs#L2184)). Decide whether to warn on save when a glyph belongs to multiple groups on a side (and/or flatten into glyph exceptions for the dropped groups).

---

## Verification Checklist (when implemented)

- **Compiler (`babelfont-rs` + `harfrust` shaping tests):**
  - Overlapping groups compile to valid GPOS Format 1 + Format 2; higher-priority group overrides lower-priority group on shared pairs while lower-priority group still applies to all other pairs (proving no Class-0 shadowing and no cumulative double-kerning).
  - Ungrouped glyph–glyph pairs (including explicit `0`) override all overlapping group rules.
  - Variable-font interpolation across stations where an override group pair exists on only one station.
  - RTL overlapping kerning groups shape identically in HarfRust and Counterpunch’s live resolver.
- **Parity (`counterpunch-core` + `webapp` + `counterpunch-py`):**
  - `resolve_kerning`, `kerning-utils.ts`, and compiled HarfRust shaping agree 100% on precedence, including numeric group names (`"0"`, `"1"`).
  - Reordering groups updates both live preview and compiled TTF immediately.
- **Cloud back-compat:**
  - New legacy-room fixture proving older rooms open, edit, reorder, hand over, and compile cleanly.
