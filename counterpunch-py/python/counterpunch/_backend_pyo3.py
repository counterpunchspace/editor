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

    def set_font_name(self, field: str, lang: str, value: str) -> None:
        _core.set_font_name(self._handle, field, lang, str(value))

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

    def plan_kerning_pair_cleanup(self) -> dict[str, Any]:
        return json.loads(_core.plan_kerning_pair_cleanup(self._handle))

    def apply_kerning_pair_cleanup(self) -> dict[str, Any]:
        return json.loads(_core.apply_kerning_pair_cleanup(self._handle))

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

    def set_station_metric(self, station_id: str, metric_name: str, value: int) -> None:
        _core.set_station_metric(self._handle, station_id, metric_name, int(round(float(value))))

    def set_kerning_pair(self, station_id: str, pair_key: str, value: int | None) -> None:
        _core.set_kerning_pair(self._handle, station_id, pair_key, None if value is None else int(round(float(value))))

    def set_kerning_rtl_pair(self, station_id: str, pair_key: str, value: int | None) -> None:
        _core.set_kerning_rtl_pair(self._handle, station_id, pair_key, None if value is None else int(round(float(value))))

    def add_station_guide(self, station_id: str, x: float, y: float, angle: float, name: str | None) -> str:
        return str(_core.add_station_guide(self._handle, station_id, float(x), float(y), float(angle), name))

    def remove_station_guide(self, station_id: str, guide_index: int) -> None:
        _core.remove_station_guide(self._handle, station_id, int(guide_index))

    # ── Glyph mutations ──────────────────────────────────────────────────────

    def set_glyph_codepoints(self, glyph_name: str, codepoints: list[int]) -> None:
        _core.set_glyph_codepoints(self._handle, glyph_name, [int(cp) for cp in codepoints])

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

    def remove_drawing_guide(self, glyph_name: str, drawing_id: str, guide_index: int) -> None:
        _core.remove_drawing_guide(self._handle, glyph_name, drawing_id, int(guide_index))

    # ── Path / Node / Component mutations ────────────────────────────────────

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

    # ── Extension hooks (no GUI extensions on headless PyO3Backend) ──────────

    def ext_getattr(self, obj: Any, name: str) -> Any:
        raise AttributeError(f"'{type(obj).__name__}' object has no attribute '{name}'")

    def ext_setattr(self, obj: Any, name: str, value: Any) -> bool:
        return False
