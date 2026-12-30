"""Pyodide JS backend (`PyodideJSBackend`) connecting `counterpunch.model` to live `babelfont-model.ts`.

Every mutation flows through the live `babelfont-model.ts` methods/setters so
`assertModelMutationAllowed()`, `patch-sync-engine.ts` → `rust-yrs`, undo/redo
history, linked-window relay, and canvas invalidation stay 100% intact.
"""

from __future__ import annotations

from collections import OrderedDict
import json
from typing import Any, Callable

import js
import pyodide.ffi


def _is_nullish(value: Any) -> bool:
    if value is None:
        return True
    t = type(value)
    js_undef = getattr(pyodide.ffi, "JsUndefined", None)
    return t is pyodide.ffi.JsNull or (js_undef is not None and t is js_undef)


class _ItemEpoch:
    """Which state the places of a window’s items are of.

    JavaScript says when it changes, so that reading it is no call into
    JavaScript: every access of a node, drawing or glyph does.
    """

    _of_window: dict[int, _ItemEpoch] = {}

    def __init__(self, moves: Any) -> None:
        self._moves = moves  # Its `js_id` isn’t used again while we have it.
        self.value = int(moves.epoch)
        moves.listeners.add(pyodide.ffi.create_proxy(self._set))

    def _set(self, epoch: int, *_: Any) -> None:
        self.value = int(epoch)

    @classmethod
    def of(cls, js_font: Any) -> _ItemEpoch | None:
        moves = getattr(js_font, "_itemMoves", None)
        if _is_nullish(moves):
            return None
        epoch = cls._of_window.get(moves.js_id)
        if epoch is None:
            epoch = cls._of_window[moves.js_id] = cls(moves)
        return epoch


def _to_py_json(js_val: Any) -> Any:
    if _is_nullish(js_val):
        return None
    raw = js.JSON.stringify(js_val)
    if _is_nullish(raw):
        return None
    text = str(raw)
    if not text or text == "undefined":
        return None
    return json.loads(text)


def _to_js_value(value: Any) -> Any:
    if value is None or isinstance(value, (str, int, float, bool)):
        return value
    return pyodide.ffi.to_js(value, dict_converter=js.Object.fromEntries)


class PyodideJSBackend:
    """In-browser `babelfont-model.ts` implementation of `ModelBackend`."""

    _CACHE_MAX_ENTRIES = 256

    def __init__(
        self,
        js_font: Any,
        *,
        wrap_js_ext: Callable[[Any, str | None, str | None], Any] | None = None,
        unwrap_py_ext: Callable[[Any], Any] | None = None,
        make_selection_proxy: Callable[[Any, PyodideJSBackend], Any] | None = None,
        owns_js_font: bool = False,
    ) -> None:
        self._js_font = js_font
        self._wrap_js_ext = wrap_js_ext
        self._unwrap_py_ext = unwrap_py_ext
        self._make_selection_proxy = make_selection_proxy
        self._owns_js_font = bool(owns_js_font)
        self._closed = False
        self._item_epoch = _ItemEpoch.of(js_font)
        self._mutation_counter: int = 0
        self._cache_key: tuple[int | None, int] | None = None
        self._summary_cache: dict[str, Any] | None = None
        self._glyph_cache: OrderedDict[str, dict[str, Any] | None] = OrderedDict()
        self._drawing_cache: OrderedDict[tuple[str, str], dict[str, Any]] = OrderedDict()

    def _doc_revision(self) -> int | None:
        handle = getattr(self._js_font, "docHandle", None)
        if not _is_nullish(handle):
            try:
                h = int(handle)
            except Exception:
                h = 0
            if h > 0:
                try:
                    sym_for = getattr(getattr(js, "Symbol", None), "for", None)
                    global_this = getattr(js, "globalThis", None)
                    if sym_for is not None and global_this is not None:
                        rust_backend = js.Reflect.get(
                            global_this, sym_for("counterpunch.rustDocBackend")
                        )
                        if not _is_nullish(rust_backend):
                            doc_rev_fn = getattr(rust_backend, "doc_revision", None)
                            if callable(doc_rev_fn):
                                return int(doc_rev_fn(h))
                except Exception:
                    pass
        rev_attr = getattr(self._js_font, "docRevision", None)
        if not _is_nullish(rev_attr):
            try:
                return int(rev_attr() if callable(rev_attr) else rev_attr)
            except Exception:
                pass
        return None

    def _invalidate_caches(self) -> None:
        self._mutation_counter += 1
        self._cache_key = None
        self._summary_cache = None
        self._glyph_cache.clear()
        self._drawing_cache.clear()

    def _sync_cache_rev(self) -> None:
        key = (self._doc_revision(), self._mutation_counter)
        if key != self._cache_key:
            self._cache_key = key
            self._summary_cache = None
            self._glyph_cache.clear()
            self._drawing_cache.clear()

    @property
    def js_font(self) -> Any:
        return self._js_font

    @property
    def identity(self) -> Any:
        handle = getattr(self._js_font, "docHandle", None)
        if not _is_nullish(handle):
            try:
                return ("js_doc", int(handle))
            except Exception:
                pass
        return ("js_obj", id(self._js_font))

    @property
    def item_epoch(self) -> int:
        """Changes when a collaborator’s change moved items while a script waited."""
        return self._item_epoch.value if self._item_epoch else 0

    def follow_item(
        self, glyph_name: str | None, owner_id: str | None, path: list[str | int], epoch: int
    ) -> tuple[str | None, list[str | int]]:
        try:
            item = json.loads(
                self._js_font._followItem(glyph_name, owner_id, json.dumps(path), epoch)
            )
        except pyodide.ffi.JsException as error:
            if str(getattr(error, "name", "")) != "ItemGoneError":
                raise
            raise LookupError(str(error.message)) from None
        return item["glyphName"], item["path"]

    # ── JS object resolution helpers ─────────────────────────────────────────

    def _js_glyph(self, glyph_name: str) -> Any:
        g = self._js_font.findGlyph(glyph_name)
        if _is_nullish(g):
            raise KeyError(f"Glyph '{glyph_name}' not found")
        return g

    def _js_drawing(self, glyph_name: str, drawing_id: str) -> Any:
        g = self._js_glyph(glyph_name)
        d = g.findDrawingById(drawing_id)
        if _is_nullish(d):
            raise KeyError(f"Drawing '{drawing_id}' not found on glyph '{glyph_name}'")
        return d

    def _js_station(self, station_id: str) -> Any:
        st = self._js_font.findStation(station_id)
        if _is_nullish(st):
            raise KeyError(f"Station '{station_id}' not found")
        return st

    def _js_shape(self, glyph_name: str, drawing_id: str, shape_index: int) -> Any:
        d = self._js_drawing(glyph_name, drawing_id)
        shapes = d.shapes
        if _is_nullish(shapes) or shape_index < 0 or shape_index >= int(shapes.length):
            raise IndexError(shape_index)
        return js.Reflect.get(shapes, shape_index)

    def _js_path(self, glyph_name: str, drawing_id: str, shape_index: int) -> Any:
        return self._js_shape(glyph_name, drawing_id, shape_index).asPath()

    def _js_component(self, glyph_name: str, drawing_id: str, shape_index: int) -> Any:
        return self._js_shape(glyph_name, drawing_id, shape_index).asComponent()

    def _js_node(self, glyph_name: str, drawing_id: str, shape_index: int, node_index: int) -> Any:
        p = self._js_path(glyph_name, drawing_id, shape_index)
        nodes = p.nodes
        if _is_nullish(nodes) or node_index < 0 or node_index >= int(nodes.length):
            raise IndexError(node_index)
        return js.Reflect.get(nodes, node_index)

    def _js_anchor(self, glyph_name: str, drawing_id: str, anchor_index: int) -> Any:
        d = self._js_drawing(glyph_name, drawing_id)
        anchors = d.anchors
        if _is_nullish(anchors) or anchor_index < 0 or anchor_index >= int(anchors.length):
            raise IndexError(anchor_index)
        return js.Reflect.get(anchors, anchor_index)

    def resolve_js_object(self, obj: Any) -> Any:
        """Resolve a unified Python model object back to its live `babelfont-model.ts` JS instance."""
        cls_name = type(obj).__name__
        if cls_name == "Font":
            return self._js_font
        if cls_name == "Glyph":
            return self._js_glyph(obj._glyph_name)
        if cls_name == "Drawing":
            return self._js_drawing(obj._glyph_name, obj._id)
        if cls_name == "Shape":
            return self._js_shape(obj._glyph_name, obj._drawing_id, obj._shape_index)
        if cls_name == "Path":
            return self._js_path(obj._glyph_name, obj._drawing_id, obj._shape_index)
        if cls_name == "Component":
            return self._js_component(obj._glyph_name, obj._drawing_id, obj._shape_index)
        if cls_name == "Node":
            return self._js_node(obj._glyph_name, obj._drawing_id, obj._shape_index, obj._node_index)
        if cls_name == "Anchor":
            return self._js_anchor(obj._glyph_name, obj._drawing_id, obj._anchor_index)
        if cls_name == "Station":
            return self._js_station(obj._id)
        if cls_name == "Axis":
            ax = self._js_font.findAxisByTag(obj._tag)
            if not _is_nullish(ax):
                return ax
            axes = self._js_font.axes
            if not _is_nullish(axes):
                for i in range(int(axes.length)):
                    item = js.Reflect.get(axes, i)
                    if str(getattr(item, "id", "")) == obj._tag:
                        return item
            raise KeyError(f"Axis '{obj._tag}' not found")
        if cls_name == "Instance":
            instances = self._js_font.instances
            if not _is_nullish(instances):
                for i in range(int(instances.length)):
                    item = js.Reflect.get(instances, i)
                    if str(getattr(item, "id", "")) == obj._id:
                        return item
            raise KeyError(f"Instance '{obj._id}' not found")
        if cls_name == "Guide":
            owner = obj._owner
            idx = obj._guide_index
            if owner is not None and idx is not None:
                js_owner = self.resolve_js_object(owner)
                guides = js_owner.guides
                if not _is_nullish(guides) and 0 <= idx < int(guides.length):
                    return js.Reflect.get(guides, idx)
            raise KeyError("Guide cannot be resolved to a live JS object")
        if cls_name == "FeatureVariationGlyph":
            js_glyph = self._js_glyph(obj._glyph.name)
            fvs = js_glyph.featureVariations
            if not _is_nullish(fvs):
                for i in range(int(fvs.length)):
                    item = js.Reflect.get(fvs, i)
                    if str(getattr(item, "id", "")) == obj.id or str(getattr(item, "name", "")) == obj.id:
                        return item
            raise KeyError(f"FeatureVariationGlyph '{obj.id}' not found")
        raise TypeError(f"Cannot resolve '{cls_name}' to a live JS model object")

    def wrap_js_model(self, js_obj: Any, font_wrapper: Any) -> Any | None:
        """If `js_obj` is a `babelfont-model.ts` model instance, return its unified Python wrapper."""
        from counterpunch.model import (
            Anchor,
            Axis,
            Component,
            Drawing,
            FeatureVariationGlyph,
            Font,
            Glyph,
            Guide,
            Instance,
            Node,
            Path,
            Shape,
            Station,
        )

        tag = str(js.Object.prototype.toString.call(js_obj))
        if not (tag.startswith("[object ") and tag.endswith("]")):
            return None
        cls_name = tag[8:-1]
        if cls_name == "Font":
            if js_obj == self._js_font:
                return font_wrapper
            return Font(
                PyodideJSBackend(
                    js_obj,
                    wrap_js_ext=self._wrap_js_ext,
                    unwrap_py_ext=self._unwrap_py_ext,
                    make_selection_proxy=self._make_selection_proxy,
                )
            )
        if cls_name == "Glyph":
            return Glyph(font_wrapper, str(js_obj.name))
        if cls_name == "Station":
            return Station(font_wrapper, str(js_obj.id))
        if cls_name == "Axis":
            return Axis(font_wrapper, str(getattr(js_obj, "tag", "") or getattr(js_obj, "id", "")))
        if cls_name == "Instance":
            return Instance(font_wrapper, str(js_obj.id))
        if cls_name == "Drawing":
            js_glyph = js_obj.parent()
            if not _is_nullish(js_glyph):
                return Drawing(font_wrapper, str(js_glyph.name), str(js_obj.id))
        if cls_name == "Anchor":
            js_drawing = js_obj.parent()
            if not _is_nullish(js_drawing):
                js_glyph = js_drawing.parent()
                idx = getattr(js_obj, "_index", None)
                if not _is_nullish(js_glyph) and not _is_nullish(idx):
                    return Anchor(font_wrapper, str(js_glyph.name), str(js_drawing.id), int(idx))
        if cls_name == "Node":
            js_path = js_obj.parent()
            if not _is_nullish(js_path):
                js_shape = js_path.parent()
                js_drawing = js_shape.parent() if not _is_nullish(js_shape) else None
                js_glyph = js_drawing.parent() if not _is_nullish(js_drawing) else None
                shape_idx = getattr(js_shape, "_index", None) if not _is_nullish(js_shape) else None
                node_idx = getattr(js_obj, "_index", None)
                if not _is_nullish(js_glyph) and not _is_nullish(shape_idx) and not _is_nullish(node_idx):
                    return Node(font_wrapper, str(js_glyph.name), str(js_drawing.id), int(shape_idx), int(node_idx))
        if cls_name in ("Shape", "Path", "Component"):
            js_shape = js_obj if cls_name == "Shape" else js_obj.parent()
            js_drawing = js_shape.parent() if not _is_nullish(js_shape) else None
            js_glyph = js_drawing.parent() if not _is_nullish(js_drawing) else None
            shape_idx = getattr(js_shape, "_index", None) if not _is_nullish(js_shape) else None
            if not _is_nullish(js_glyph) and not _is_nullish(shape_idx):
                target_cls = {"Shape": Shape, "Path": Path, "Component": Component}[cls_name]
                return target_cls(font_wrapper, str(js_glyph.name), str(js_drawing.id), int(shape_idx))
        if cls_name == "Guide":
            js_owner = js_obj.parent()
            idx = getattr(js_obj, "_index", None)
            data = _to_py_json(getattr(js_obj, "data", None)) or {}
            owner_py = self.wrap_js_model(js_owner, font_wrapper) if not _is_nullish(js_owner) else None
            return Guide(data, owner=owner_py, index=None if _is_nullish(idx) else int(idx))
        if cls_name == "FeatureVariationGlyph":
            js_glyph = js_obj.parent()
            if not _is_nullish(js_glyph):
                return FeatureVariationGlyph(Glyph(font_wrapper, str(js_glyph.name)), str(getattr(js_obj, "id", "")))
        return None

    # ── Font-level queries & mutations ───────────────────────────────────────

    def font_summary(self) -> dict[str, Any]:
        self._sync_cache_rev()
        if self._summary_cache is not None:
            return self._summary_cache
        js_font = self._js_font
        js_glyphs = getattr(js_font, "glyphs", None)
        glyph_order: list[str] = []
        if not _is_nullish(js_glyphs):
            for i in range(int(js_glyphs.length)):
                g = js.Reflect.get(js_glyphs, i)
                name = getattr(g, "name", None)
                if not _is_nullish(name):
                    glyph_order.append(str(name))

        def _extract_array_data(js_arr: Any) -> list[dict[str, Any]]:
            out: list[dict[str, Any]] = []
            if _is_nullish(js_arr):
                return out
            for i in range(int(js_arr.length)):
                item = js.Reflect.get(js_arr, i)
                raw_data = getattr(item, "data", item)
                parsed = _to_py_json(raw_data)
                if isinstance(parsed, dict):
                    out.append(parsed)
            return out

        axes = _extract_array_data(getattr(js_font, "axes", None))
        stations = _extract_array_data(getattr(js_font, "stations", None))
        raw_instances = _extract_array_data(getattr(js_font, "instances", None))
        instances = []
        for idx, inst in enumerate(raw_instances):
            entry = dict(inst)
            if not entry.get("id"):
                entry["id"] = f"instance-{idx}"
            instances.append(entry)

        summary = {
            "upm": int(getattr(js_font, "upm", 1000)),
            "version": _to_py_json(getattr(js_font, "version", None)) or [0, 0],
            "glyph_order": glyph_order,
            "axes": axes,
            "stations": stations,
            "instances": instances,
            "names": _to_py_json(getattr(js_font, "names", None)) or {},
            "features": _to_py_json(getattr(js_font, "features", None))
            or {"classes": {}, "prefixes": {}, "features": []},
            "first_kern_groups": _to_py_json(getattr(js_font, "first_kern_groups", None)) or {},
            "second_kern_groups": _to_py_json(getattr(js_font, "second_kern_groups", None)) or {},
            "format_specific": _to_py_json(getattr(js_font, "format_specific", None)) or {},
        }
        self._summary_cache = summary
        return summary

    def glyph_json(self, glyph_name: str) -> dict[str, Any] | None:
        self._sync_cache_rev()
        if glyph_name in self._glyph_cache:
            self._glyph_cache.move_to_end(glyph_name)
            return self._glyph_cache[glyph_name]
        g = self._js_font.findGlyph(glyph_name)
        val = None if _is_nullish(g) else _to_py_json(g.data)
        self._glyph_cache[glyph_name] = val
        if len(self._glyph_cache) > self._CACHE_MAX_ENTRIES:
            self._glyph_cache.popitem(last=False)
        return val

    def drawing_json(self, glyph_name: str, drawing_id: str) -> dict[str, Any]:
        self._sync_cache_rev()
        cache_key = (glyph_name, drawing_id)
        if cache_key in self._drawing_cache:
            self._drawing_cache.move_to_end(cache_key)
            return self._drawing_cache[cache_key]
        d = self._js_drawing(glyph_name, drawing_id)
        data = _to_py_json(d.toJSON())
        if data is None:
            raise KeyError(f"Drawing '{drawing_id}' not found on glyph '{glyph_name}'")
        raw_offset = data.pop("offset", None)
        if isinstance(raw_offset, (int, float)) and raw_offset != 0:
            dx = float(raw_offset)
            for shape in data.get("shapes") or ():
                if not isinstance(shape, dict):
                    continue
                inner = shape.get("Path", shape) if "Path" in shape else shape
                nodes = inner.get("nodes") if isinstance(inner, dict) else None
                if isinstance(nodes, list):
                    for node in nodes:
                        if isinstance(node, dict) and isinstance(node.get("x"), (int, float)):
                            nx = float(node["x"]) + dx
                            node["x"] = 0.0 if nx == 0.0 else nx
                    continue
                comp = shape.get("Component", shape) if "Component" in shape else shape
                if isinstance(comp, dict) and "reference" in comp:
                    tr = comp.get("transform")
                    if isinstance(tr, dict):
                        trans = tr.get("translation")
                        if isinstance(trans, list) and len(trans) >= 2:
                            tx = float(trans[0]) + dx
                            trans[0] = 0.0 if tx == 0.0 else tx
            for anchor in data.get("anchors") or ():
                if isinstance(anchor, dict) and isinstance(anchor.get("x"), (int, float)):
                    ax = float(anchor["x"]) + dx
                    anchor["x"] = 0.0 if ax == 0.0 else ax
        self._drawing_cache[cache_key] = data
        if len(self._drawing_cache) > self._CACHE_MAX_ENTRIES:
            self._drawing_cache.popitem(last=False)
        return data

    def set_font_name(self, field: str, lang: str, value: str | None) -> None:
        try:
            names = self._js_font.names
            entry = js.Reflect.get(names, field)
            if value is None:
                if not _is_nullish(entry):
                    js.Reflect.deleteProperty(entry, lang)
            elif _is_nullish(entry):
                entry = _to_js_value({lang: str(value)})
                js.Reflect.set(names, field, entry)
            else:
                js.Reflect.set(entry, lang, str(value))
        finally:
            self._invalidate_caches()

    def set_upm(self, upm: int) -> None:
        try:
            self._js_font.upm = int(upm)
        finally:
            self._invalidate_caches()

    def set_version(self, major: int, minor: int) -> None:
        try:
            self._js_font.version = _to_js_value([int(major), int(minor)])
        finally:
            self._invalidate_caches()

    def set_note(self, note: str | None) -> None:
        try:
            self._js_font.note = None if note is None else str(note)
        finally:
            self._invalidate_caches()

    def set_date(self, iso_date: str) -> None:
        try:
            self._js_font.date = str(iso_date)
        finally:
            self._invalidate_caches()

    def set_custom_ot_value(self, key: str, value: Any) -> None:
        try:
            ot = self._js_font.custom_ot_values
            if value is None:
                if not _is_nullish(ot):
                    js.Reflect.deleteProperty(ot, str(key))
            else:
                if _is_nullish(ot):
                    self._js_font.custom_ot_values = _to_js_value({str(key): value})
                else:
                    js.Reflect.set(ot, str(key), _to_js_value(value))
        finally:
            self._invalidate_caches()

    def set_kern_groups(self, is_first: bool, groups: dict[str, list[str]]) -> None:
        try:
            attr = "first_kern_groups" if is_first else "second_kern_groups"
            setattr(self._js_font, attr, _to_js_value(groups))
        finally:
            self._invalidate_caches()

    def counterpunch_manages_kerning_groups(self) -> bool:
        return bool(getattr(self._js_font, "counterpunchManagesKerningGroups", False))

    def set_counterpunch_manages_kerning_groups(self, enabled: bool) -> None:
        try:
            self._js_font.setCounterpunchManagesKerningGroups(bool(enabled))
        finally:
            self._invalidate_caches()

    def positioning_rules(self) -> dict[str, Any]:
        return _to_py_json(self._js_font.positioningRules())

    def feature_classes_with(self, glyph_name: str) -> list[tuple[str, int]]:
        classes = _to_py_json(self._js_font.featureClassesWith(glyph_name))
        return [(str(name), int(size)) for name, size in classes]

    def match_positioning_rules(self, runs: list[list[str]]) -> list[dict[str, Any]]:
        return _to_py_json(self._js_font.matchPositioningRules(_to_js_value(runs)))

    def edit_positioning_rule(self, edit: dict[str, Any]) -> str | None:
        try:
            rule_id = self._js_font.editPositioningRule(_to_js_value(edit))
            return None if _is_nullish(rule_id) else str(rule_id)
        finally:
            self._invalidate_caches()

    def rename_kerning_group(self, is_first: bool, old_name: str, new_name: str) -> dict[str, Any]:
        try:
            side = "first" if is_first else "second"
            return _to_py_json(self._js_font.renameKerningGroup(side, str(old_name), str(new_name))) or {}
        finally:
            self._invalidate_caches()

    def merge_kerning_groups(self, is_first: bool, source_name: str, target_name: str) -> dict[str, Any]:
        try:
            side = "first" if is_first else "second"
            return _to_py_json(self._js_font.mergeKerningGroups(side, str(source_name), str(target_name))) or {}
        finally:
            self._invalidate_caches()

    def plan_kerning_pair_cleanup(self) -> dict[str, Any]:
        return _to_py_json(self._js_font.planKerningPairCleanup()) or {}

    def apply_kerning_pair_cleanup(self) -> dict[str, Any]:
        try:
            return _to_py_json(self._js_font.cleanUpKerningPairs()) or {}
        finally:
            self._invalidate_caches()

    def find_glyph_by_codepoint(self, codepoint: int) -> str | None:
        g = self._js_font.findGlyphByCodepoint(int(codepoint))
        return None if _is_nullish(g) else str(g.name)

    def add_glyph(self, name: str, category: str, codepoints: list[int]) -> None:
        try:
            g = self._js_font.addGlyph(str(name), str(category))
            if codepoints:
                g.codepoints = _to_js_value([int(cp) for cp in codepoints])
        finally:
            self._invalidate_caches()

    def duplicate_glyph(self, source_name: str, new_name: str) -> None:
        try:
            src = self._js_glyph(source_name)
            self._js_font.duplicateGlyph(src, str(new_name))
        finally:
            self._invalidate_caches()

    def rename_glyphs(self, pairs: list[tuple[str, str]]) -> None:
        try:
            self._js_font.renameGlyphs(_to_js_value([[old, new] for old, new in pairs]))
        finally:
            self._invalidate_caches()

    def preflight_delete_glyphs(self, names: list[str]) -> dict[str, Any]:
        return _to_py_json(self._js_font.preflightDeleteGlyphs(_to_js_value(names))) or {}

    def delete_glyphs(self, names: list[str]) -> int:
        try:
            before = int(self._js_font.glyphCount)
            self._js_font.deleteGlyphs(_to_js_value(names))
            after = int(self._js_font.glyphCount)
            return max(0, before - after)
        finally:
            self._invalidate_caches()

    def find_direct_component_dependents(self, component_glyph_name: str) -> list[str]:
        res = self._js_font.findDirectGlyphsUsingComponent(str(component_glyph_name))
        return _to_py_json(res) or []

    def collect_component_dependent_glyphs(self, seeds: list[str]) -> set[str]:
        res = self._js_font.collectComponentDependentGlyphs(_to_js_value(seeds))
        if _is_nullish(res):
            return set()
        arr = getattr(js.Array, "from")(res)
        return set(_to_py_json(arr) or [])

    def preflight_manual_component_conversion(self) -> dict[str, Any]:
        return _to_py_json(self._js_font.preflightManualComponentConversion()) or {}

    def convert_matching_manual_components_to_automatic(self) -> dict[str, Any]:
        try:
            res = self._js_font.convertMatchingManualComponentsToAutomatic()
            converted = getattr(res, "convertedGlyphNames", None)
            names = _to_py_json(getattr(js.Array, "from")(converted)) if not _is_nullish(converted) else []
            return {
                "convertedGlyphNames": names or [],
                "compositeGlyphCount": int(getattr(res, "compositeGlyphCount", 0)),
            }
        finally:
            self._invalidate_caches()

    def convert_to_counterpunch(
        self, options: dict[str, Any], inputs: dict[str, Any]
    ) -> dict[str, Any]:
        try:
            res = self._js_font.convertToCounterpunch(
                _to_js_value(options), _to_js_value(inputs)
            )
            return _to_py_json(res) or {}
        finally:
            self._invalidate_caches()

    def recompose_for_kerning_group_membership(self, pair_side: str, glyph_names: list[str]) -> set[str]:
        try:
            res = self._js_font.rebuildAutomaticCompositesForKerningGroupMembership(
                str(pair_side), _to_js_value(glyph_names)
            )
            if _is_nullish(res):
                return set()
            arr = getattr(js.Array, "from")(res)
            return set(_to_py_json(arr) or [])
        finally:
            self._invalidate_caches()

    def get_plugin_setting(self, plugin_id: str, setting_id: str) -> Any:
        val = self._js_font.getPluginSetting(str(plugin_id), str(setting_id))
        return _to_py_json(val)

    def set_plugin_setting(self, plugin_id: str, setting_id: str, value: Any) -> None:
        try:
            self._js_font.setPluginSetting(str(plugin_id), str(setting_id), _to_js_value(value))
        finally:
            self._invalidate_caches()

    def analyze_opentype_code(self, code: str) -> dict[str, bool]:
        res = _to_py_json(self._js_font.analyzeOpenTypeCode(str(code))) or {}
        return {"hasGSUB": bool(res.get("hasGSUB")), "hasGPOS": bool(res.get("hasGPOS"))}

    def to_json_string(self) -> str:
        return str(self._js_font.toJSONString())

    def expand_strokes(self, remove_overlaps: bool = True) -> None:
        try:
            for i in range(int(self._js_font.glyphs.length)):
                g = js.Reflect.get(self._js_font.glyphs, i)
                drawings = getattr(g, "drawings", None)
                if _is_nullish(drawings):
                    continue
                for j in range(int(drawings.length)):
                    js.Reflect.get(drawings, j).expandStrokes(bool(remove_overlaps))
        finally:
            self._invalidate_caches()

    def compile_font(
        self,
        *,
        subset: list[str] | None = None,
        skip_features: bool = False,
        produce_varc_table: bool = False,
        feature_overlay: str | None = None,
    ) -> bytes:
        opts: dict[str, Any] = {
            "skipFeatures": bool(skip_features),
            "produceVarcTable": bool(produce_varc_table),
        }
        if subset is not None:
            opts["subset"] = list(subset)
        if feature_overlay is not None:
            opts["featureOverlay"] = str(feature_overlay)
        raw = self._js_font.compile(_to_js_value(opts))
        return bytes(raw.to_py()) if hasattr(raw, "to_py") else bytes(raw)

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
        _ = ttf_bytes
        opts: dict[str, Any] = {}
        if variations:
            opts["location"] = {str(k): float(v) for k, v in variations}
        if features:
            opts["features"] = [str(f) for f in features]
        if direction is not None:
            opts["direction"] = str(direction)
        if script is not None:
            opts["script"] = str(script)
        if language is not None:
            opts["language"] = str(language)
        res = self._js_font.shape(str(text), _to_js_value(opts))
        return _to_py_json(res) or []

    def copy_font(self, automatics: bool | None = None) -> PyodideJSBackend:
        cloned = (
            self._js_font.copy(_to_js_value({"automatics": bool(automatics)}))
            if automatics is not None
            else self._js_font.copy()
        )
        return PyodideJSBackend(
            cloned,
            wrap_js_ext=self._wrap_js_ext,
            unwrap_py_ext=self._unwrap_py_ext,
            make_selection_proxy=self._make_selection_proxy,
            owns_js_font=True,
        )

    def close(self) -> None:
        # Borrowed JS Fonts owned by the browser editor (e.g. window.currentFontModel)
        # must never be closed when a Python wrapper is garbage-collected or exited.
        # Owned clones (from `copy_font()`) release their RustDocStore handle once.
        if self._closed:
            return
        self._closed = True
        self._invalidate_caches()
        if not self._owns_js_font:
            return
        close_fn = getattr(self._js_font, "close", None)
        if callable(close_fn):
            close_fn()

    # ── Station mutations ────────────────────────────────────────────────────

    def add_station(self, request: dict[str, Any]) -> dict[str, Any]:
        try:
            res = self._js_font.addStationSync(_to_js_value(request))
            return _to_py_json(res) or {}
        finally:
            self._invalidate_caches()

    def remove_stations(self, station_ids: list[str]) -> dict[str, Any]:
        try:
            res = self._js_font.removeStationsSync(_to_js_value([str(s) for s in station_ids]))
            return _to_py_json(res) or {}
        finally:
            self._invalidate_caches()

    def reinterpolate_station(self, station_id: str) -> dict[str, Any]:
        try:
            res = self._js_font.reinterpolateStationSync(str(station_id))
            return _to_py_json(res) or {}
        finally:
            self._invalidate_caches()

    def add_axis(self, request: dict[str, Any]) -> dict[str, Any]:
        try:
            res = self._js_font.addAxisSync(_to_js_value(request))
            return _to_py_json(res) or {}
        finally:
            self._invalidate_caches()

    def set_station_metric(self, station_id: str, metric_name: str, value: int | None) -> None:
        try:
            st = self._js_station(station_id)
            if value is None:
                js.Reflect.deleteProperty(st.metrics, metric_name)
            else:
                js.Reflect.set(st.metrics, metric_name, int(round(float(value))))
        finally:
            self._invalidate_caches()

    def set_station_name(self, station_id: str, lang: str, value: str | None) -> None:
        try:
            st = self._js_station(station_id)
            name_obj = st.name
            if value is None:
                if not _is_nullish(name_obj):
                    js.Reflect.deleteProperty(name_obj, lang)
            elif _is_nullish(name_obj):
                st.name = _to_js_value({lang: str(value)})
            else:
                js.Reflect.set(name_obj, lang, str(value))
        finally:
            self._invalidate_caches()

    def set_station_location(self, station_id: str, location: list[tuple[str, float]]) -> None:
        try:
            st = self._js_station(station_id)
            st.location = _to_js_value({str(k): float(v) for k, v in location})
        finally:
            self._invalidate_caches()

    def set_kerning_pair(self, station_id: str, pair_key: str, value: int | None) -> None:
        try:
            st = self._js_station(station_id)
            if value is None:
                js.Reflect.deleteProperty(st.kerning, pair_key)
            else:
                js.Reflect.set(st.kerning, pair_key, int(round(float(value))))
        finally:
            self._invalidate_caches()

    def set_kerning_rtl_pair(self, station_id: str, pair_key: str, value: int | None) -> None:
        try:
            st = self._js_station(station_id)
            if value is None:
                js.Reflect.deleteProperty(st.kerning_rtl, pair_key)
            else:
                js.Reflect.set(st.kerning_rtl, pair_key, int(round(float(value))))
        finally:
            self._invalidate_caches()

    def add_station_guide(self, station_id: str, x: float, y: float, angle: float, name: str | None) -> str:
        try:
            st = self._js_station(station_id)
            pos = _to_js_value({"x": float(x), "y": float(y), "angle": float(angle)})
            guide = st.addGuide(pos, name) if name is not None else st.addGuide(pos)
            gid = getattr(guide, "id", None)
            return "" if _is_nullish(gid) else str(gid)
        finally:
            self._invalidate_caches()

    def remove_station_guide(self, station_id: str, guide_index: int) -> None:
        try:
            self._js_station(station_id).removeGuide(int(guide_index))
        finally:
            self._invalidate_caches()

    # ── Glyph mutations ──────────────────────────────────────────────────────

    def set_glyph_codepoints(self, glyph_name: str, codepoints: list[int]) -> None:
        try:
            self._js_glyph(glyph_name).codepoints = _to_js_value([int(cp) for cp in codepoints])
        finally:
            self._invalidate_caches()

    def add_drawing(
        self,
        glyph_name: str,
        width: float,
        master_type: str,
        master_id: str | None,
        requested_id: str | None,
    ) -> str:
        try:
            g = self._js_glyph(glyph_name)
            st_obj: dict[str, Any] = {"type": master_type}
            if master_id is not None:
                st_obj["master"] = master_id
            js_st = _to_js_value(st_obj)
            d = (
                g.addDrawing(float(width), js_st, requested_id)
                if requested_id is not None
                else g.addDrawing(float(width), js_st)
            )
            return str(d.id)
        finally:
            self._invalidate_caches()

    def add_background_drawing(self, glyph_name: str, foreground_drawing_id: str) -> str:
        try:
            g = self._js_glyph(glyph_name)
            fg = self._js_drawing(glyph_name, foreground_drawing_id)
            bg = g.addBackgroundDrawing(fg)
            return str(bg.id)
        finally:
            self._invalidate_caches()

    def remove_drawing_by_id(self, glyph_name: str, drawing_id: str) -> None:
        try:
            self._js_glyph(glyph_name).removeDrawingById(str(drawing_id))
        finally:
            self._invalidate_caches()

    def calculate_outline_compatibility(self, glyph_name: str) -> dict[str, Any]:
        return _to_py_json(self._js_glyph(glyph_name).calculateOutlineCompatibility()) or {}

    def add_feature_variation(self, glyph_name: str, axis_rules: list[dict[str, Any]]) -> str:
        try:
            fv = self._js_glyph(glyph_name).addFeatureVariation(_to_js_value(axis_rules))
            # Match canonical familyId serialization used by Glyph.getFeatureVariationDrawingEntries
            return json.dumps(axis_rules, separators=(",", ":")) if _is_nullish(getattr(fv, "id", None)) else str(fv.id)
        finally:
            self._invalidate_caches()

    def set_feature_variation_axis_rules(
        self, glyph_name: str, family_id: str, axis_rules: list[dict[str, Any]]
    ) -> str:
        try:
            js_glyph = self._js_glyph(glyph_name)
            fvs = js_glyph.featureVariations
            if not _is_nullish(fvs):
                for i in range(int(fvs.length)):
                    fv = js.Reflect.get(fvs, i)
                    rules = _to_py_json(getattr(fv, "axisRules", None))
                    cur_fid = json.dumps(rules, separators=(",", ":")) if isinstance(rules, list) else str(getattr(fv, "id", ""))
                    if cur_fid == family_id or str(getattr(fv, "id", "")) == family_id:
                        updated = fv.setAxisRules(_to_js_value(axis_rules))
                        uid = getattr(updated, "id", None)
                        return json.dumps(axis_rules, separators=(",", ":")) if _is_nullish(uid) else str(uid)
            raise KeyError(f"FeatureVariationGlyph '{family_id}' not found on glyph '{glyph_name}'")
        finally:
            self._invalidate_caches()

    def remove_feature_variation(self, glyph_name: str, family_id: str) -> None:
        try:
            js_glyph = self._js_glyph(glyph_name)
            fvs = js_glyph.featureVariations
            if not _is_nullish(fvs):
                for i in range(int(fvs.length)):
                    fv = js.Reflect.get(fvs, i)
                    rules = _to_py_json(getattr(fv, "axisRules", None))
                    cur_fid = json.dumps(rules, separators=(",", ":")) if isinstance(rules, list) else str(getattr(fv, "id", ""))
                    if cur_fid == family_id or str(getattr(fv, "id", "")) == family_id:
                        js_glyph.removeFeatureVariation(fv)
                        return
            js_glyph.removeFeatureVariation(str(family_id))
        finally:
            self._invalidate_caches()

    # ── Drawing mutations ────────────────────────────────────────────────────

    def drawing_bounds(
        self, glyph_name: str, drawing_id: str, include_anchors: bool
    ) -> tuple[float, float, float, float] | None:
        raw = self._js_drawing(glyph_name, drawing_id).getBoundingBox(bool(include_anchors))
        if _is_nullish(raw):
            return None
        d = _to_py_json(raw)
        if not isinstance(d, dict):
            return None
        return (float(d["minX"]), float(d["minY"]), float(d["maxX"]), float(d["maxY"]))

    def drawing_lsb(self, glyph_name: str, drawing_id: str) -> float:
        return float(self._js_drawing(glyph_name, drawing_id).lsb)

    def drawing_rsb(self, glyph_name: str, drawing_id: str) -> float:
        return float(self._js_drawing(glyph_name, drawing_id).rsb)

    def set_drawing_width(self, glyph_name: str, drawing_id: str, width: float) -> None:
        try:
            self._js_drawing(glyph_name, drawing_id).width = float(width)
        finally:
            self._invalidate_caches()

    def set_drawing_lsb(self, glyph_name: str, drawing_id: str, lsb: float) -> None:
        try:
            self._js_drawing(glyph_name, drawing_id).lsb = float(lsb)
        finally:
            self._invalidate_caches()

    def set_drawing_rsb(self, glyph_name: str, drawing_id: str, rsb: float) -> None:
        try:
            self._js_drawing(glyph_name, drawing_id).rsb = float(rsb)
        finally:
            self._invalidate_caches()

    def set_drawing_location(self, glyph_name: str, drawing_id: str, location: list[tuple[str, float]]) -> None:
        try:
            self._js_drawing(glyph_name, drawing_id).location = _to_js_value({k: float(v) for k, v in location})
        finally:
            self._invalidate_caches()

    def set_drawing_name(self, glyph_name: str, drawing_id: str, name: str | None) -> None:
        try:
            self._js_drawing(glyph_name, drawing_id).name = name
        finally:
            self._invalidate_caches()

    def is_automatic_aligned_drawing(self, glyph_name: str, drawing_id: str) -> bool:
        return bool(self._js_drawing(glyph_name, drawing_id).isAutomaticAlignedDrawing())

    def to_compile_drawing_json(self, glyph_name: str, drawing_id: str) -> dict[str, Any]:
        return _to_py_json(self._js_drawing(glyph_name, drawing_id).toCompileJSON()) or {}

    def add_path(self, glyph_name: str, drawing_id: str, closed: bool) -> None:
        try:
            self._js_drawing(glyph_name, drawing_id).addPath(bool(closed))
        finally:
            self._invalidate_caches()

    def expand_drawing_strokes(self, glyph_name: str, drawing_id: str, remove_overlaps: bool) -> None:
        try:
            self._js_drawing(glyph_name, drawing_id).expandStrokes(bool(remove_overlaps))
        finally:
            self._invalidate_caches()

    def add_component(self, glyph_name: str, drawing_id: str, reference: str, automatic: bool) -> None:
        try:
            comp = self._js_drawing(glyph_name, drawing_id).addComponent(str(reference))
            if not automatic:
                comp.automaticAlignment = False
        finally:
            self._invalidate_caches()

    def decompose_component(self, glyph_name: str, drawing_id: str, shape_index: int) -> int | None:
        try:
            js_shape = self._js_drawing(glyph_name, drawing_id).shapes[int(shape_index)]
            res = js_shape.asComponent().decompose()
            return None if res is None else int(res)
        finally:
            self._invalidate_caches()

    def remove_shape(self, glyph_name: str, drawing_id: str, shape_index: int) -> None:
        try:
            self._js_drawing(glyph_name, drawing_id).removeShape(int(shape_index))
        finally:
            self._invalidate_caches()

    def add_anchor(self, glyph_name: str, drawing_id: str, x: float, y: float, name: str) -> None:
        try:
            self._js_drawing(glyph_name, drawing_id).addAnchor(float(x), float(y), str(name))
        finally:
            self._invalidate_caches()

    def update_anchor(
        self,
        glyph_name: str,
        drawing_id: str,
        anchor_index: int,
        x: float | None,
        y: float | None,
        name: str | None,
    ) -> None:
        try:
            anc = self._js_anchor(glyph_name, drawing_id, anchor_index)
            if x is not None:
                anc.x = float(x)
            if y is not None:
                anc.y = float(y)
            if name is not None:
                anc.name = str(name)
        finally:
            self._invalidate_caches()

    def remove_anchor(self, glyph_name: str, drawing_id: str, anchor_index: int) -> None:
        try:
            self._js_drawing(glyph_name, drawing_id).removeAnchor(int(anchor_index))
        finally:
            self._invalidate_caches()

    def add_drawing_guide(
        self, glyph_name: str, drawing_id: str, x: float, y: float, angle: float, name: str | None
    ) -> str:
        try:
            d = self._js_drawing(glyph_name, drawing_id)
            pos = _to_js_value({"x": float(x), "y": float(y), "angle": float(angle)})
            guide = d.addGuide(pos, name) if name is not None else d.addGuide(pos)
            gid = getattr(guide, "id", None)
            return "" if _is_nullish(gid) else str(gid)
        finally:
            self._invalidate_caches()

    def remove_drawing_guide(self, glyph_name: str, drawing_id: str, guide_index: int) -> None:
        try:
            self._js_drawing(glyph_name, drawing_id).removeGuide(int(guide_index))
        finally:
            self._invalidate_caches()

    # ── Path / Node / Component mutations ────────────────────────────────────

    def set_path_is_subtraction(self, glyph_name: str, drawing_id: str, shape_index: int, is_subtraction: bool) -> None:
        try:
            self._js_path(glyph_name, drawing_id, shape_index).boolean.isSubtraction = bool(is_subtraction)
        finally:
            self._invalidate_caches()

    def set_path_stroke_json(self, glyph_name: str, drawing_id: str, shape_index: int, patch_json: str | None) -> None:
        try:
            stroke = self._js_path(glyph_name, drawing_id, shape_index).stroke
            if patch_json is None:
                stroke.clear()
                return
            patch = json.loads(patch_json)
            opts: dict[str, Any] = {}
            if "strokeWidth" in patch:
                opts["width"] = patch["strokeWidth"]
            if "strokeHeight" in patch:
                opts["height"] = patch["strokeHeight"]
            if "strokePos" in patch:
                opts["position"] = patch["strokePos"]
            if "lineCapStart" in patch:
                opts["capStart"] = patch["lineCapStart"]
            if "lineCapEnd" in patch:
                opts["capEnd"] = patch["lineCapEnd"]
            if "lineJoin" in patch:
                opts["join"] = patch["lineJoin"]
            stroke.set(_to_js_value(opts))
        finally:
            self._invalidate_caches()

    def expand_path_stroke(
        self, glyph_name: str, drawing_id: str, shape_index: int, remove_overlaps: bool
    ) -> int:
        try:
            expanded = self._js_path(glyph_name, drawing_id, shape_index).stroke.expand(
                bool(remove_overlaps)
            )
            return 0 if _is_nullish(expanded) else int(expanded.length)
        finally:
            self._invalidate_caches()

    def set_path_closed(self, glyph_name: str, drawing_id: str, shape_index: int, closed: bool) -> None:
        try:
            self._js_path(glyph_name, drawing_id, shape_index).closed = bool(closed)
        finally:
            self._invalidate_caches()

    def reverse_path(self, glyph_name: str, drawing_id: str, shape_index: int) -> None:
        try:
            self._js_path(glyph_name, drawing_id, shape_index)._reverseDirection()
        finally:
            self._invalidate_caches()

    def set_path_start_node(self, glyph_name: str, drawing_id: str, shape_index: int, node_index: int) -> None:
        try:
            self._js_path(glyph_name, drawing_id, shape_index)._setStartNode(int(node_index))
        finally:
            self._invalidate_caches()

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
        try:
            node = self._js_path(glyph_name, drawing_id, shape_index).nodes[int(node_index)]
            if nodetype is not None:
                node.nodetype = str(nodetype)
            if smooth is not None:
                node.smooth = bool(smooth)
        finally:
            self._invalidate_caches()

    def set_component_anchor(
        self, glyph_name: str, drawing_id: str, shape_index: int, anchor: str | None
    ) -> None:
        try:
            comp = self._js_drawing(glyph_name, drawing_id).shapes[int(shape_index)].asComponent()
            comp.anchor = anchor
        finally:
            self._invalidate_caches()

    def set_glyph_metadata(
        self,
        glyph_name: str,
        *,
        category: str | None = None,
        exported: bool | None = None,
        production_name: Any = ...,
    ) -> None:
        try:
            g = self._js_glyph(glyph_name)
            if category is not None:
                g.category = str(category)
            if exported is not None:
                g.exported = bool(exported)
            if production_name is not ...:
                g.production_name = None if production_name is None else str(production_name)
        finally:
            self._invalidate_caches()

    def set_glyph_metrics_key(self, glyph_name: str, is_left: bool, key: str | None) -> None:
        try:
            g = self._js_glyph(glyph_name)
            if is_left:
                g.leftMetricsKey = key
            else:
                g.rightMetricsKey = key
        finally:
            self._invalidate_caches()

    def set_drawing_metrics_key(
        self, glyph_name: str, drawing_id: str, is_left: bool, key: str | None
    ) -> None:
        try:
            d = self._js_drawing(glyph_name, drawing_id)
            if is_left:
                d.leftMetricsKey = key
            else:
                d.rightMetricsKey = key
        finally:
            self._invalidate_caches()

    def resolve_drawing_metrics_key(
        self, glyph_name: str, drawing_id: str, is_left: bool
    ) -> float | None:
        d = self._js_drawing(glyph_name, drawing_id)
        val = d.resolveMetricsKey("left" if is_left else "right")
        return None if _is_nullish(val) else float(val)

    def counterpunch_manages_features(self) -> bool:
        return bool(getattr(self._js_font, "counterpunchManagesFeatures", False))

    def set_counterpunch_manages_features(self, enabled: bool) -> None:
        try:
            self._js_font.setCounterpunchManagesFeatures(bool(enabled))
        finally:
            self._invalidate_caches()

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
        try:
            self._js_path(glyph_name, drawing_id, shape_index).insertNode(
                int(node_index), float(x), float(y), str(nodetype), bool(smooth)
            )
        finally:
            self._invalidate_caches()

    def remove_node(self, glyph_name: str, drawing_id: str, shape_index: int, node_index: int) -> None:
        try:
            self._js_path(glyph_name, drawing_id, shape_index).removeNode(int(node_index))
        finally:
            self._invalidate_caches()

    def set_node_position(
        self, glyph_name: str, drawing_id: str, shape_index: int, node_index: int, x: float, y: float
    ) -> None:
        try:
            n = self._js_node(glyph_name, drawing_id, shape_index, node_index)
            n.x = float(x)
            n.y = float(y)
        finally:
            self._invalidate_caches()

    def set_node_pen_points_json(
        self, glyph_name: str, drawing_id: str, shape_index: int, node_index: int, payload: str | None
    ) -> None:
        try:
            n = self._js_node(glyph_name, drawing_id, shape_index, node_index)
            n.clearPenPoints()
            if payload:
                for spec in json.loads(payload):
                    opts = dict(spec)
                    if "strokePos" in opts:
                        opts["position"] = opts.pop("strokePos")
                    n.addPenPoint(_to_js_value(opts))
        finally:
            self._invalidate_caches()

    def set_component_reference(self, glyph_name: str, drawing_id: str, shape_index: int, reference: str) -> None:
        try:
            self._js_component(glyph_name, drawing_id, shape_index).reference = str(reference)
        finally:
            self._invalidate_caches()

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
        try:
            tr = self._js_component(glyph_name, drawing_id, shape_index).transform
            if translation is not None:
                tr.translation = _to_js_value([float(translation[0]), float(translation[1])])
            if scale is not None:
                tr.scale = _to_js_value([float(scale[0]), float(scale[1])])
            if rotation is not None:
                tr.rotation = float(rotation)
            if skew is not None:
                tr.skew = _to_js_value([float(skew[0]), float(skew[1])])
        finally:
            self._invalidate_caches()

    def get_component_automatic_alignment(self, glyph_name: str, drawing_id: str, shape_index: int) -> bool:
        return bool(self._js_component(glyph_name, drawing_id, shape_index).automaticAlignment)

    def set_component_automatic_alignment(
        self, glyph_name: str, drawing_id: str, shape_index: int, automatic: bool
    ) -> None:
        try:
            self._js_component(glyph_name, drawing_id, shape_index).automaticAlignment = bool(automatic)
        finally:
            self._invalidate_caches()

    # ── GUI-only extension forwarding (preserves 100% browser interactivity) ─

    def ext_getattr(self, obj: Any, name: str) -> Any:
        js_obj = self.resolve_js_object(obj)
        cls_name = type(obj).__name__
        if cls_name == "Drawing" and name == "selection" and self._make_selection_proxy is not None:
            return self._make_selection_proxy(js_obj, self)
        raw = getattr(js_obj, name)
        if callable(raw) and getattr(raw, "typeof", "") == "function":
            def _method(*args: Any, **kwargs: Any) -> Any:
                if kwargs:
                    raise TypeError("Keyword arguments are not supported on JS extension methods")
                unwrapped = [self._unwrap_py_ext(a) if self._unwrap_py_ext else _to_js_value(a) for a in args]
                try:
                    res = raw(*unwrapped)
                finally:
                    self._invalidate_caches()
                return self._wrap_js_ext(res, cls_name, name) if self._wrap_js_ext else res
            return _method
        return self._wrap_js_ext(raw, cls_name, name) if self._wrap_js_ext else raw

    def ext_setattr(self, obj: Any, name: str, value: Any) -> bool:
        try:
            js_obj = self.resolve_js_object(obj)
            cls_name = type(obj).__name__
            if cls_name == "Drawing" and name == "selection":
                if self._unwrap_py_ext is not None:
                    setattr(js_obj, name, self._unwrap_py_ext(("__selection__", value)))
                    return True
            unwrapped = self._unwrap_py_ext(value) if self._unwrap_py_ext else _to_js_value(value)
            setattr(js_obj, name, unwrapped)
            return True
        finally:
            self._invalidate_caches()
