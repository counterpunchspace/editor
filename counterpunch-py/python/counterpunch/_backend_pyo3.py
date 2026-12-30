"""PyO3 backend (`PyO3Backend`) connecting `counterpunch.model` to Rust `counterpunch._core`."""

from __future__ import annotations

from collections import OrderedDict
import json
from typing import Any

from counterpunch import _core


class PyO3Backend:
    """Native Rust `counterpunch._core` implementation of `ModelBackend`."""

    def __init__(self, handle: int) -> None:
        self._handle = int(handle)
        self._closed = False
        self._cache_rev: int = -1
        self._summary_cache: dict[str, Any] | None = None
        self._glyph_cache: OrderedDict[str, dict[str, Any] | None] = OrderedDict()

    @property
    def identity(self) -> int:
        return self._handle

    # Nothing but the script changes the font.
    item_epoch = 0

    def follow_item(
        self, glyph_name: str | None, owner_id: str | None, path: list[str | int], epoch: int
    ) -> tuple[str | None, list[str | int]]:
        return glyph_name, path

    @property
    def handle(self) -> int:
        return self._handle

    def _sync_cache_rev(self) -> int:
        rev = _core.font_revision(self._handle)
        if rev != self._cache_rev:
            self._cache_rev = rev
            self._summary_cache = None
            self._glyph_cache.clear()
        return rev

    # ── Font-level queries & mutations ───────────────────────────────────────

    def font_summary(self) -> dict[str, Any]:
        self._sync_cache_rev()
        if self._summary_cache is None:
            self._summary_cache = json.loads(_core.font_summary_json(self._handle))
        return self._summary_cache

    def glyph_json(self, glyph_name: str) -> dict[str, Any] | None:
        self._sync_cache_rev()
        if glyph_name in self._glyph_cache:
            self._glyph_cache.move_to_end(glyph_name)
            return self._glyph_cache[glyph_name]
        raw = _core.get_glyph_json(self._handle, glyph_name)
        val = json.loads(raw) if raw is not None else None
        self._glyph_cache[glyph_name] = val
        if len(self._glyph_cache) > 256:
            self._glyph_cache.popitem(last=False)
        return val

    def drawing_json(self, glyph_name: str, drawing_id: str) -> dict[str, Any]:
        g = self.glyph_json(glyph_name)
        if g is None:
            raise KeyError(f"Glyph '{glyph_name}' not found")
        for d in g.get("layers") or []:
            if d.get("id") == drawing_id:
                return d
        raise KeyError(f"Drawing '{drawing_id}' not found on glyph '{glyph_name}'")

    def set_font_name(self, field: str, lang: str, value: str | None) -> None:
        _core.set_font_name(self._handle, field, lang, None if value is None else str(value))

    def set_upm(self, upm: int) -> None:
        _core.set_upm(self._handle, int(upm))

    def set_version(self, major: int, minor: int) -> None:
        _core.set_version(self._handle, int(major), int(minor))

    def set_note(self, note: str | None) -> None:
        _core.set_note(self._handle, None if note is None else str(note))

    def set_date(self, iso_date: str) -> None:
        _core.set_date(self._handle, str(iso_date))

    def set_custom_ot_value(self, key: str, value: Any) -> None:
        _core.set_custom_ot_value(
            self._handle, str(key), None if value is None else json.dumps(value)
        )

    def set_kern_groups(self, is_first: bool, groups: dict[str, list[str]]) -> None:
        _core.set_kern_groups(self._handle, is_first, json.dumps(groups))

    def counterpunch_manages_kerning_groups(self) -> bool:
        return bool(_core.counterpunch_manages_kerning_groups(self._handle))

    def set_counterpunch_manages_kerning_groups(self, enabled: bool) -> None:
        _core.set_counterpunch_manages_kerning_groups(self._handle, bool(enabled))

    def rename_kerning_group(self, is_first: bool, old_name: str, new_name: str) -> dict[str, Any]:
        return json.loads(_core.rename_kerning_group(self._handle, bool(is_first), str(old_name), str(new_name)))

    def merge_kerning_groups(self, is_first: bool, source_name: str, target_name: str) -> dict[str, Any]:
        return json.loads(_core.merge_kerning_groups(self._handle, bool(is_first), str(source_name), str(target_name)))

    def delete_kerning_group(self, is_first: bool, group_name: str) -> int:
        return int(_core.delete_kerning_group(self._handle, bool(is_first), str(group_name)))

    def plan_automatic_kerning_groups(
        self, mode: str = "fill-missing", hints: dict[str, dict[str, str]] | None = None
    ) -> dict[str, Any]:
        return json.loads(
            _core.plan_automatic_kerning_groups(
                self._handle, str(mode), None if hints is None else json.dumps(hints)
            )
        )

    def apply_automatic_kerning_groups(
        self,
        mode: str = "fill-missing",
        hints: dict[str, dict[str, str]] | None = None,
        enable_managed: bool = True,
    ) -> dict[str, Any]:
        return json.loads(
            _core.apply_automatic_kerning_groups(
                self._handle,
                str(mode),
                None if hints is None else json.dumps(hints),
                bool(enable_managed),
            )
        )

    def plan_kerning_pair_cleanup(self) -> dict[str, Any]:
        return json.loads(_core.plan_kerning_pair_cleanup(self._handle))

    def apply_kerning_pair_cleanup(self) -> dict[str, Any]:
        return json.loads(_core.apply_kerning_pair_cleanup(self._handle))

    def counterpunch_manages_features(self) -> bool:
        return bool(_core.counterpunch_manages_features(self._handle))

    def set_counterpunch_manages_features(self, enabled: bool) -> None:
        _core.set_counterpunch_manages_features(self._handle, bool(enabled))

    def set_feature_class(self, name: str, code: str, automatic: bool = False) -> None:
        _core.set_feature_class(self._handle, str(name), str(code), bool(automatic))

    def remove_feature_class(self, name: str) -> None:
        _core.remove_feature_class(self._handle, str(name))

    def rename_feature_class(self, old_name: str, new_name: str) -> None:
        _core.rename_feature_class(self._handle, str(old_name), str(new_name))

    def set_feature_prefix(self, name: str, code: str, automatic: bool = False) -> None:
        _core.set_feature_prefix(self._handle, str(name), str(code), bool(automatic))

    def remove_feature_prefix(self, name: str) -> None:
        _core.remove_feature_prefix(self._handle, str(name))

    def rename_feature_prefix(self, old_name: str, new_name: str) -> None:
        _core.rename_feature_prefix(self._handle, str(old_name), str(new_name))

    def positioning_rules(self) -> dict[str, Any]:
        return json.loads(_core.positioning_rules(self._handle))

    def feature_classes_with(self, glyph_name: str) -> list[tuple[str, int]]:
        return _core.feature_classes_with(self._handle, glyph_name)

    def match_positioning_rules(self, runs: list[list[str]]) -> list[dict[str, Any]]:
        return json.loads(_core.match_positioning_rules(self._handle, runs))

    def edit_positioning_rule(self, edit: dict[str, Any]) -> str | None:
        return _core.edit_positioning_rule(self._handle, json.dumps(edit))

    def add_feature(
        self, tag: str, code: str, automatic: bool = False, index: int | None = None
    ) -> int:
        return int(_core.add_feature(self._handle, str(tag), str(code), bool(automatic), index))

    def set_feature(
        self,
        index: int,
        *,
        tag: str | None = None,
        code: str | None = None,
        automatic: bool | None = None,
    ) -> None:
        _core.set_feature(self._handle, int(index), tag, code, automatic)

    def remove_feature(self, index: int) -> None:
        _core.remove_feature(self._handle, int(index))

    def reorder_features(self, indices: list[int]) -> None:
        _core.reorder_features(self._handle, [int(i) for i in indices])

    def incompatible_glyph_names(self) -> list[str]:
        return list(_core.incompatible_glyph_names(self._handle))

    def wrong_contour_direction_glyph_names(self) -> list[str]:
        return list(_core.wrong_contour_direction_glyph_names(self._handle))

    def compile_font(
        self,
        *,
        subset: list[str] | None = None,
        skip_features: bool = False,
        produce_varc_table: bool = False,
        feature_overlay: str | None = None,
    ) -> bytes:
        return bytes(
            _core.compile_font(
                self._handle,
                subset,
                bool(skip_features),
                bool(produce_varc_table),
                feature_overlay,
            )
        )

    def shape_ttf(
        self,
        ttf_bytes: bytes,
        text: str,
        *,
        variations: list[tuple[str, float]] | None = None,
        features: list[str] | None = None,
        direction: str | None = None,
        script: str | None = None,
        language: str | None = None,
    ) -> list[dict[str, Any]]:
        raw = _core.shape_ttf(
            ttf_bytes,
            str(text),
            variations,
            features,
            direction,
            script,
            language,
        )
        return json.loads(raw)

    def find_glyph_by_codepoint(self, codepoint: int) -> str | None:
        return _core.find_glyph_by_codepoint(self._handle, int(codepoint))

    def add_glyph(self, name: str, category: str, codepoints: list[int]) -> None:
        _core.add_glyph(self._handle, str(name), str(category), list(codepoints))

    def duplicate_glyph(self, source_name: str, new_name: str) -> None:
        _core.duplicate_glyph(self._handle, source_name, str(new_name))

    def rename_glyphs(self, pairs: list[tuple[str, str]]) -> None:
        _core.rename_glyphs(self._handle, pairs)

    def preflight_delete_glyphs(self, names: list[str]) -> dict[str, Any]:
        return json.loads(_core.preflight_delete_glyphs(self._handle, names))

    def delete_glyphs(self, names: list[str]) -> int:
        return int(_core.delete_glyphs(self._handle, names))

    def find_direct_component_dependents(self, component_glyph_name: str) -> list[str]:
        return list(_core.find_direct_component_dependents(self._handle, str(component_glyph_name)))

    def collect_component_dependent_glyphs(self, seeds: list[str]) -> set[str]:
        return set(_core.collect_component_dependent_glyphs(self._handle, seeds))

    def preflight_manual_component_conversion(self) -> dict[str, Any]:
        return json.loads(_core.preflight_manual_component_conversion(self._handle))

    def convert_matching_manual_components_to_automatic(self) -> dict[str, Any]:
        return json.loads(_core.convert_matching_manual_components_to_automatic(self._handle))

    def convert_to_counterpunch(
        self, options: dict[str, Any], inputs: dict[str, Any]
    ) -> dict[str, Any]:
        return json.loads(
            _core.convert_to_counterpunch(
                self._handle, json.dumps(options), json.dumps(inputs)
            )
        )

    def recompose_for_kerning_group_membership(self, pair_side: str, glyph_names: list[str]) -> set[str]:
        _ = pair_side
        if not glyph_names:
            return set()
        return set(_core.recompose_for_kerning_group_membership(self._handle, glyph_names))

    def get_plugin_setting(self, plugin_id: str, setting_id: str) -> Any:
        raw = _core.get_plugin_setting(self._handle, str(plugin_id), str(setting_id))
        return json.loads(raw) if raw is not None else None

    def set_plugin_setting(self, plugin_id: str, setting_id: str, value: Any) -> None:
        _core.set_plugin_setting(self._handle, str(plugin_id), str(setting_id), json.dumps(value))

    def analyze_opentype_code(self, code: str) -> dict[str, bool]:
        return json.loads(_core.analyze_opentype_code_py(str(code)))

    def to_json_string(self) -> str:
        return _core.to_json_string(self._handle)

    def expand_strokes(self, remove_overlaps: bool = True) -> None:
        _core.expand_strokes(self._handle, bool(remove_overlaps))

    def copy_font(self, automatics: bool | None = None) -> PyO3Backend:
        return PyO3Backend(_core.copy_font(self._handle, automatics))

    def close(self) -> None:
        if not self._closed:
            _core.drop_font(self._handle)
            self._closed = True
            self._summary_cache = None
            self._glyph_cache.clear()

    # ── Station mutations ────────────────────────────────────────────────────

    def add_station(self, request: dict[str, Any]) -> dict[str, Any]:
        return json.loads(_core.add_station(self._handle, json.dumps(request)))

    def remove_stations(self, station_ids: list[str]) -> dict[str, Any]:
        return json.loads(_core.remove_stations(self._handle, [str(s) for s in station_ids]))

    def reinterpolate_station(self, station_id: str) -> dict[str, Any]:
        return json.loads(_core.reinterpolate_station(self._handle, str(station_id)))

    def add_axis(self, request: dict[str, Any]) -> dict[str, Any]:
        return json.loads(_core.add_axis(self._handle, json.dumps(request)))

    def remove_axis(self, tag_or_id: str) -> None:
        _core.remove_axis(self._handle, str(tag_or_id))

    def reorder_axes(self, tags_or_ids: list[str]) -> None:
        _core.reorder_axes(self._handle, [str(x) for x in tags_or_ids])

    def update_axis(
        self,
        tag_or_id: str,
        *,
        name: dict[str, str] | None = None,
        tag: str | None = None,
        min: float | None = None,
        default: float | None = None,
        max: float | None = None,
        hidden: bool | None = None,
        map: Any = ...,
    ) -> None:
        map_json = None if map is ... else ("null" if map is None else json.dumps(map))
        _core.update_axis(
            self._handle,
            str(tag_or_id),
            None if name is None else json.dumps(name),
            tag,
            None if min is None else float(min),
            None if default is None else float(default),
            None if max is None else float(max),
            None if hidden is None else bool(hidden),
            map_json,
        )

    def set_station_name(self, station_id: str, lang: str, value: str | None) -> None:
        _core.set_station_name(self._handle, station_id, lang, None if value is None else str(value))

    def set_station_location(self, station_id: str, location: list[tuple[str, float]]) -> None:
        _core.set_station_location(
            self._handle, station_id, [(str(k), float(v)) for k, v in location]
        )

    def reorder_stations(self, station_ids: list[str]) -> None:
        _core.reorder_stations(self._handle, [str(s) for s in station_ids])

    def add_instance(
        self,
        name: dict[str, str],
        location: list[tuple[str, float]],
        linked_style: str | None = None,
        requested_id: str | None = None,
    ) -> str:
        return str(
            _core.add_instance(
                self._handle,
                json.dumps(name),
                [(str(k), float(v)) for k, v in location],
                linked_style,
                requested_id,
            )
        )

    def remove_instance(self, instance_id: str) -> None:
        _core.remove_instance(self._handle, str(instance_id))

    def reorder_instances(self, instance_ids: list[str]) -> None:
        _core.reorder_instances(self._handle, [str(i) for i in instance_ids])

    def update_instance(
        self,
        instance_id: str,
        *,
        name: dict[str, str] | None = None,
        location: list[tuple[str, float]] | None = None,
        linked_style: Any = ...,
    ) -> None:
        ls_json = (
            None
            if linked_style is ...
            else ("null" if linked_style is None else json.dumps(str(linked_style)))
        )
        _core.update_instance(
            self._handle,
            str(instance_id),
            None if name is None else json.dumps(name),
            None if location is None else [(str(k), float(v)) for k, v in location],
            ls_json,
        )

    def set_station_metric(self, station_id: str, metric_name: str, value: int | None) -> None:
        _core.set_station_metric(
            self._handle,
            station_id,
            metric_name,
            None if value is None else int(round(float(value))),
        )

    def resolve_kerning_pair(
        self, station_id: str, first: str, second: str, rtl: bool = False
    ) -> float | None:
        val = _core.resolve_kerning_pair(self._handle, station_id, str(first), str(second), bool(rtl))
        return None if val is None else float(val)

    def set_kerning_pair(self, station_id: str, pair_key: str, value: int | None) -> None:
        _core.set_kerning_pair(self._handle, station_id, pair_key, None if value is None else int(round(float(value))))

    def set_kerning_rtl_pair(self, station_id: str, pair_key: str, value: int | None) -> None:
        _core.set_kerning_rtl_pair(self._handle, station_id, pair_key, None if value is None else int(round(float(value))))

    def add_station_guide(self, station_id: str, x: float, y: float, angle: float, name: str | None) -> str:
        return str(_core.add_station_guide(self._handle, station_id, float(x), float(y), float(angle), name))

    def update_station_guide(
        self,
        station_id: str,
        guide_index: int,
        *,
        x: float | None = None,
        y: float | None = None,
        angle: float | None = None,
        name: Any = ...,
        color: Any = ...,
    ) -> None:
        name_json = None if name is ... else ("null" if name is None else json.dumps(str(name)))
        color_json = None if color is ... else ("null" if color is None else json.dumps(color))
        _core.update_station_guide(
            self._handle,
            station_id,
            int(guide_index),
            None if x is None else float(x),
            None if y is None else float(y),
            None if angle is None else float(angle),
            name_json,
            color_json,
        )

    def remove_station_guide(self, station_id: str, guide_index: int) -> None:
        _core.remove_station_guide(self._handle, station_id, int(guide_index))

    # ── Glyph mutations ──────────────────────────────────────────────────────

    def set_glyph_codepoints(self, glyph_name: str, codepoints: list[int]) -> None:
        _core.set_glyph_codepoints(self._handle, glyph_name, [int(cp) for cp in codepoints])

    def set_glyph_metadata(
        self,
        glyph_name: str,
        *,
        category: str | None = None,
        exported: bool | None = None,
        production_name: Any = ...,
    ) -> None:
        pn_json = (
            None
            if production_name is ...
            else ("null" if production_name is None else json.dumps(str(production_name)))
        )
        _core.set_glyph_metadata(self._handle, glyph_name, category, exported, pn_json)

    def set_glyph_metrics_key(self, glyph_name: str, is_left: bool, key: str | None) -> None:
        _core.set_glyph_metrics_key(
            self._handle, glyph_name, bool(is_left), None if key is None else str(key)
        )

    def interpolate_glyph_drawing(
        self, glyph_name: str, location: list[tuple[str, float]]
    ) -> dict[str, Any]:
        return json.loads(
            _core.interpolate_glyph_drawing(
                self._handle, glyph_name, [(str(k), float(v)) for k, v in location]
            )
        )

    def add_drawing(
        self,
        glyph_name: str,
        width: float,
        master_type: str,
        master_id: str | None,
        requested_id: str | None,
    ) -> str:
        return str(_core.add_drawing(self._handle, glyph_name, float(width), master_type, master_id, requested_id))

    def add_background_drawing(self, glyph_name: str, foreground_drawing_id: str) -> str:
        return str(_core.add_background_drawing(self._handle, glyph_name, foreground_drawing_id))

    def remove_drawing_by_id(self, glyph_name: str, drawing_id: str) -> None:
        _core.remove_drawing_by_id(self._handle, glyph_name, drawing_id)

    def calculate_outline_compatibility(self, glyph_name: str) -> dict[str, Any]:
        return json.loads(_core.calculate_outline_compatibility(self._handle, glyph_name))

    def add_feature_variation(self, glyph_name: str, axis_rules: list[dict[str, Any]]) -> str:
        return str(_core.add_feature_variation(self._handle, glyph_name, json.dumps(axis_rules)))

    def set_feature_variation_axis_rules(
        self, glyph_name: str, family_id: str, axis_rules: list[dict[str, Any]]
    ) -> str:
        return str(_core.set_feature_variation_axis_rules(self._handle, glyph_name, family_id, json.dumps(axis_rules)))

    def remove_feature_variation(self, glyph_name: str, family_id: str) -> None:
        _core.remove_feature_variation(self._handle, glyph_name, family_id)

    # ── Drawing mutations ────────────────────────────────────────────────────

    def drawing_bounds(
        self, glyph_name: str, drawing_id: str, include_anchors: bool
    ) -> tuple[float, float, float, float] | None:
        raw = _core.drawing_bounds(self._handle, glyph_name, drawing_id, bool(include_anchors))
        if raw is None:
            return None
        return (float(raw[0]), float(raw[1]), float(raw[2]), float(raw[3]))

    def drawing_lsb(self, glyph_name: str, drawing_id: str) -> float:
        return float(_core.drawing_lsb(self._handle, glyph_name, drawing_id))

    def drawing_rsb(self, glyph_name: str, drawing_id: str) -> float:
        return float(_core.drawing_rsb(self._handle, glyph_name, drawing_id))

    def set_drawing_width(self, glyph_name: str, drawing_id: str, width: float) -> None:
        _core.set_drawing_width(self._handle, glyph_name, drawing_id, float(width))

    def set_drawing_lsb(self, glyph_name: str, drawing_id: str, lsb: float) -> None:
        _core.set_drawing_lsb(self._handle, glyph_name, drawing_id, float(lsb))

    def set_drawing_rsb(self, glyph_name: str, drawing_id: str, rsb: float) -> None:
        _core.set_drawing_rsb(self._handle, glyph_name, drawing_id, float(rsb))

    def set_drawing_metrics_key(
        self, glyph_name: str, drawing_id: str, is_left: bool, key: str | None
    ) -> None:
        _core.set_drawing_metrics_key(
            self._handle, glyph_name, drawing_id, bool(is_left), None if key is None else str(key)
        )

    def resolve_drawing_metrics_key(
        self, glyph_name: str, drawing_id: str, is_left: bool
    ) -> float | None:
        val = _core.resolve_drawing_metrics_key(self._handle, glyph_name, drawing_id, bool(is_left))
        return None if val is None else float(val)

    def drawing_sidebearings_at_height(
        self, glyph_name: str, drawing_id: str, y: float
    ) -> tuple[float, float] | None:
        val = _core.drawing_sidebearings_at_height(self._handle, glyph_name, drawing_id, float(y))
        return None if val is None else (float(val[0]), float(val[1]))

    def drawing_intersections_on_line(
        self, glyph_name: str, drawing_id: str, x1: float, y1: float, x2: float, y2: float
    ) -> list[tuple[float, float]]:
        pts = _core.drawing_intersections_on_line(
            self._handle, glyph_name, drawing_id, float(x1), float(y1), float(x2), float(y2)
        )
        return [(float(px), float(py)) for px, py in pts]

    def transform_drawing(
        self, glyph_name: str, drawing_id: str, affine: tuple[float, float, float, float, float, float]
    ) -> None:
        _core.transform_drawing(
            self._handle, glyph_name, drawing_id, [float(v) for v in affine]
        )

    def apply_drawing_boolean(
        self, glyph_name: str, drawing_id: str, op_name: str, shape_indices: list[int] | None = None
    ) -> int:
        return int(
            _core.apply_drawing_boolean(
                self._handle,
                glyph_name,
                drawing_id,
                str(op_name),
                None if shape_indices is None else [int(i) for i in shape_indices],
            )
        )

    def reinterpolate_drawing(self, glyph_name: str, drawing_id: str) -> None:
        _core.reinterpolate_drawing(self._handle, glyph_name, drawing_id)

    def set_drawing_location(self, glyph_name: str, drawing_id: str, location: list[tuple[str, float]]) -> None:
        _core.set_drawing_location(self._handle, glyph_name, drawing_id, location)

    def set_drawing_name(self, glyph_name: str, drawing_id: str, name: str | None) -> None:
        _core.set_drawing_name(self._handle, glyph_name, drawing_id, name)

    def is_automatic_aligned_drawing(self, glyph_name: str, drawing_id: str) -> bool:
        return bool(_core.is_automatic_aligned_drawing(self._handle, glyph_name, drawing_id))

    def to_compile_drawing_json(self, glyph_name: str, drawing_id: str) -> dict[str, Any]:
        return json.loads(_core.to_compile_drawing_json(self._handle, glyph_name, drawing_id))

    def add_path(self, glyph_name: str, drawing_id: str, closed: bool) -> None:
        _core.add_path(self._handle, glyph_name, drawing_id, bool(closed))

    def expand_drawing_strokes(self, glyph_name: str, drawing_id: str, remove_overlaps: bool) -> None:
        _core.expand_drawing_strokes(self._handle, glyph_name, drawing_id, bool(remove_overlaps))

    def add_component(self, glyph_name: str, drawing_id: str, reference: str, automatic: bool) -> None:
        _core.add_component(self._handle, glyph_name, drawing_id, str(reference), bool(automatic))

    def decompose_component(self, glyph_name: str, drawing_id: str, shape_index: int) -> int | None:
        return int(_core.decompose_component(self._handle, glyph_name, drawing_id, int(shape_index)))

    def remove_shape(self, glyph_name: str, drawing_id: str, shape_index: int) -> None:
        _core.remove_shape(self._handle, glyph_name, drawing_id, int(shape_index))

    def add_anchor(self, glyph_name: str, drawing_id: str, x: float, y: float, name: str) -> None:
        _core.add_anchor(self._handle, glyph_name, drawing_id, float(x), float(y), str(name))

    def update_anchor(
        self,
        glyph_name: str,
        drawing_id: str,
        anchor_index: int,
        x: float | None,
        y: float | None,
        name: str | None,
    ) -> None:
        _core.update_anchor(self._handle, glyph_name, drawing_id, int(anchor_index), x, y, name)

    def remove_anchor(self, glyph_name: str, drawing_id: str, anchor_index: int) -> None:
        _core.remove_anchor(self._handle, glyph_name, drawing_id, int(anchor_index))

    def add_drawing_guide(
        self, glyph_name: str, drawing_id: str, x: float, y: float, angle: float, name: str | None
    ) -> str:
        return str(_core.add_drawing_guide(self._handle, glyph_name, drawing_id, float(x), float(y), float(angle), name))

    def update_drawing_guide(
        self,
        glyph_name: str,
        drawing_id: str,
        guide_index: int,
        *,
        x: float | None = None,
        y: float | None = None,
        angle: float | None = None,
        name: Any = ...,
        color: Any = ...,
    ) -> None:
        name_json = None if name is ... else ("null" if name is None else json.dumps(str(name)))
        color_json = None if color is ... else ("null" if color is None else json.dumps(color))
        _core.update_drawing_guide(
            self._handle,
            glyph_name,
            drawing_id,
            int(guide_index),
            None if x is None else float(x),
            None if y is None else float(y),
            None if angle is None else float(angle),
            name_json,
            color_json,
        )

    def remove_drawing_guide(self, glyph_name: str, drawing_id: str, guide_index: int) -> None:
        _core.remove_drawing_guide(self._handle, glyph_name, drawing_id, int(guide_index))

    # ── Path / Node / Component mutations ────────────────────────────────────

    def set_path_closed(self, glyph_name: str, drawing_id: str, shape_index: int, closed: bool) -> None:
        _core.set_path_closed(self._handle, glyph_name, drawing_id, int(shape_index), bool(closed))

    def reverse_path(self, glyph_name: str, drawing_id: str, shape_index: int) -> None:
        _core.reverse_path(self._handle, glyph_name, drawing_id, int(shape_index))

    def set_path_start_node(self, glyph_name: str, drawing_id: str, shape_index: int, node_index: int) -> None:
        _core.set_path_start_node(self._handle, glyph_name, drawing_id, int(shape_index), int(node_index))

    def transform_path(
        self,
        glyph_name: str,
        drawing_id: str,
        shape_index: int,
        affine: tuple[float, float, float, float, float, float],
    ) -> None:
        _core.transform_path(
            self._handle, glyph_name, drawing_id, int(shape_index), [float(v) for v in affine]
        )

    def set_path_is_subtraction(self, glyph_name: str, drawing_id: str, shape_index: int, is_subtraction: bool) -> None:
        _core.set_path_is_subtraction(self._handle, glyph_name, drawing_id, int(shape_index), bool(is_subtraction))

    def set_path_stroke_json(self, glyph_name: str, drawing_id: str, shape_index: int, patch_json: str | None) -> None:
        _core.set_path_stroke_json(self._handle, glyph_name, drawing_id, int(shape_index), patch_json)

    def expand_path_stroke(
        self, glyph_name: str, drawing_id: str, shape_index: int, remove_overlaps: bool
    ) -> int:
        return int(_core.expand_path_stroke(self._handle, glyph_name, drawing_id, int(shape_index), bool(remove_overlaps)))

    def insert_node(
        self,
        glyph_name: str,
        drawing_id: str,
        shape_index: int,
        node_index: int,
        x: float,
        y: float,
        nodetype: str,
        smooth: bool,
    ) -> None:
        _core.insert_node(
            self._handle, glyph_name, drawing_id, int(shape_index), int(node_index),
            float(x), float(y), nodetype, bool(smooth),
        )

    def remove_node(self, glyph_name: str, drawing_id: str, shape_index: int, node_index: int) -> None:
        _core.remove_node(self._handle, glyph_name, drawing_id, int(shape_index), int(node_index))

    def set_node_position(
        self, glyph_name: str, drawing_id: str, shape_index: int, node_index: int, x: float, y: float
    ) -> None:
        _core.set_node_position(
            self._handle, glyph_name, drawing_id, int(shape_index), int(node_index), float(x), float(y)
        )

    def set_node_attributes(
        self,
        glyph_name: str,
        drawing_id: str,
        shape_index: int,
        node_index: int,
        *,
        nodetype: str | None = None,
        smooth: bool | None = None,
    ) -> None:
        _core.set_node_attributes(
            self._handle, glyph_name, drawing_id, int(shape_index), int(node_index), nodetype, smooth
        )

    def set_node_pen_points_json(
        self, glyph_name: str, drawing_id: str, shape_index: int, node_index: int, payload: str | None
    ) -> None:
        _core.set_node_pen_points_json(
            self._handle, glyph_name, drawing_id, int(shape_index), int(node_index), payload
        )

    def set_component_reference(self, glyph_name: str, drawing_id: str, shape_index: int, reference: str) -> None:
        _core.set_component_reference(self._handle, glyph_name, drawing_id, int(shape_index), str(reference))

    def set_component_transform(
        self,
        glyph_name: str,
        drawing_id: str,
        shape_index: int,
        *,
        translation: tuple[float, float] | None = None,
        scale: tuple[float, float] | None = None,
        rotation: float | None = None,
        skew: tuple[float, float] | None = None,
    ) -> None:
        _core.set_component_transform(
            self._handle, glyph_name, drawing_id, int(shape_index),
            translation=translation, scale=scale, rotation=rotation, skew=skew,
        )

    def get_component_automatic_alignment(self, glyph_name: str, drawing_id: str, shape_index: int) -> bool:
        return bool(_core.get_component_automatic_alignment(self._handle, glyph_name, drawing_id, int(shape_index)))

    def set_component_automatic_alignment(
        self, glyph_name: str, drawing_id: str, shape_index: int, automatic: bool
    ) -> None:
        _core.set_component_automatic_alignment(self._handle, glyph_name, drawing_id, int(shape_index), bool(automatic))

    def set_component_anchor(
        self, glyph_name: str, drawing_id: str, shape_index: int, anchor: str | None
    ) -> None:
        _core.set_component_anchor(
            self._handle, glyph_name, drawing_id, int(shape_index), None if anchor is None else str(anchor)
        )

    # ── Extension hooks (no GUI extensions on headless PyO3Backend) ──────────

    def ext_getattr(self, obj: Any, name: str) -> Any:
        raise AttributeError(f"'{type(obj).__name__}' object has no attribute '{name}'")

    def ext_setattr(self, obj: Any, name: str, value: Any) -> bool:
        return False
