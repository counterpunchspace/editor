"""Unified Python Font Object Model for Counterpunch.

Single source of truth for all 16 Font Object Model classes (`Font`, `Glyph`,
`FeatureVariationGlyph`, `Drawing`, `Shape`, `Path`, `PathStroke`,
`PathBoolean`, `Node`, `PenPoint`, `Component`, `Anchor`, `Guide`, `Axis`,
`Station`, `Instance`), shared by both:

- Standalone CPython (`counterpunch-py`), backed by `PyO3Backend` (`counterpunch._core`).
- In-browser Pyodide (`webapp/py/fonteditor.py`), backed by `PyodideJSBackend`
  (`babelfont-model.ts` → `patch-sync-engine.ts` → `rust-yrs`).
"""

from __future__ import annotations

from collections.abc import Iterator, Sequence
from dataclasses import dataclass
import json
import math
from pathlib import Path as FsPath
from typing import Any, Callable, Iterable, Literal

from counterpunch._backend import ModelBackend

try:
    from counterpunch import _core  # type: ignore[attr-defined]
except ImportError:  # Pure-Python environment (e.g. Pyodide)
    _core = None  # type: ignore[assignment]


def _require_core() -> Any:
    if _core is None:
        raise RuntimeError("Native counterpunch._core extension is not available in this environment")
    return _core
from counterpunch._proxies import (
    _AttrDictProxy,
    _CodepointsProxy,
    _DeletableSequence,
    _ReadOnlySequence,
    _format_repr_degrees,
    _format_repr_location,
    _format_repr_name,
    _format_repr_number,
    _i18n_name_matches_any,
    _i18n_name_matches_default,
    _normalize_kerning_key,
)
from counterpunch._types import (
    AxisRule,
    AxisStationCopy,
    BooleanOperation,
    BoundingBox,
    CompileFilterSpec,
    ConvertToCounterpunchResult,
    DeleteGlyphsPreflight,
    DirtyReport,
    DrawingJSON,
    FeatureCodeBlock,
    FeatureVariationDrawingEntry,
    GeneratedFeatureSpec,
    GlyphCategory,
    GlyphDataRecord,
    GuideColor,
    GuidePosition,
    JsonValue,
    KerningGroupAutoMode,
    KerningGroupMergeResult,
    KerningGroupPlan,
    KerningGroupRenameResult,
    KerningPairCleanupPlan,
    KerningPairSide,
    KerningSkillHint,
    ManualConversionPreflight,
    MetricsSide,
    NodeType,
    OpenTypeCodeAnalysis,
    OutlineCompatibilityReport,
    PathStrokeOptions,
    PenPointOptions,
    ProgressCallback,
    PushResult,
    QaMessage,
    ReinterpolateStationResult,
    RemoveStationsResult,
    ShapingDirection,
    SparseSavePlan,
    StationRef,
    StrokeCapStyle,
    StrokeJoinStyle,
)


def _data_prop(key: str, coerce: Callable[[Any], Any] | None = None, default: Any = None) -> property:
    def _get(self: Any) -> Any:
        raw = self._data().get(key, default) if default is not None or coerce is None else self._data()[key]
        return coerce(raw) if coerce is not None else raw

    return property(_get)


def _dict_prop(key: str) -> property:
    return property(lambda self: _AttrDictProxy(read_fn=lambda: self._data().get(key) or {}))


@dataclass(frozen=True)
class ShapedGlyph:
    """One shaped glyph entry returned by `Font.shape()` or `shape_ttf_bytes()`."""

    glyph_id: int
    glyph_name: str
    cluster: int
    x_advance: int
    y_advance: int
    x_offset: int
    y_offset: int


class _ModelBase:
    """Base class for all Font Object Model wrappers."""

    def _get_backend(self) -> ModelBackend:
        raise NotImplementedError

    def _identity_key(self) -> tuple[Any, ...]:
        raise NotImplementedError

    def __eq__(self, other: object) -> bool:
        return isinstance(other, type(self)) and self._identity_key() == other._identity_key()

    def __hash__(self) -> int:
        return hash((type(self).__name__, *self._identity_key()))

    def __str__(self) -> str:
        return self.__repr__()

    def __getattr__(self, name: str) -> Any:
        if name.startswith("_"):
            raise AttributeError(f"'{type(self).__name__}' object has no attribute '{name}'")
        return self._get_backend().ext_getattr(self, name)

    def __setattr__(self, name: str, value: Any) -> None:
        if name.startswith("_") or hasattr(type(self), name):
            object.__setattr__(self, name, value)
            return
        try:
            backend = self._get_backend()
        except Exception:
            object.__setattr__(self, name, value)
            return
        if not backend.ext_setattr(self, name, value):
            object.__setattr__(self, name, value)


class _FontChild(_ModelBase):
    _font: Font

    def _get_backend(self) -> ModelBackend:
        return self._font._backend


class FontNames:
    """Live view over `font.names` (OpenType name table).

    Access any OpenType name field as an attribute or key, using `"dflt"` as the default language key
    (or any BCP-47 tag such as `"de"`, `"fr"`). Delete a localization with `del font.names.designer["de"]`.

    Valid field names:
    `copyright`, `family_name`, `preferred_subfamily_name`, `unique_id`, `full_name`, `version`,
    `postscript_name`, `trademark`, `manufacturer`, `designer`, `description`, `manufacturer_url`,
    `designer_url`, `license`, `license_url`, `typographic_family`, `typographic_subfamily`
    (alias: `style_name`), `compatible_full_name`, `sample_text`, `postscript_cid_name`,
    `wws_family_name`, `wws_subfamily_name`, `variations_postscript_name_prefix`.
    """

    def __init__(self, font: Font) -> None:
        self._font = font

    @staticmethod
    def _canonical_field(field: str) -> str:
        return "typographic_subfamily" if field == "style_name" else field

    def _field_proxy(self, field: str) -> _AttrDictProxy:
        canonical = self._canonical_field(field)
        return _AttrDictProxy(
            read_fn=lambda: self._font._summary()["names"].get(canonical) or {},
            write_fn=lambda lang, val: self._font._backend.set_font_name(canonical, lang, str(val)),
            delete_fn=lambda lang: self._font._backend.set_font_name(canonical, lang, None),
        )

    def __getattr__(self, name: str) -> _AttrDictProxy:
        if name.startswith("_"):
            raise AttributeError(name)
        return self._field_proxy(name)

    def __getitem__(self, key: str) -> _AttrDictProxy:
        return self._field_proxy(str(key))

    def __contains__(self, key: object) -> bool:
        return ("typographic_subfamily" if key == "style_name" else key) in self.as_dict()

    def __iter__(self) -> Iterator[str]:
        return iter(self.as_dict())

    def as_dict(self) -> dict[str, dict[str, str]]:
        """Return all localized name fields as a plain nested dict."""
        return dict(self._font._summary()["names"])

    to_py = as_dict

    def __repr__(self) -> str:
        return repr(self.as_dict())

    __str__ = __repr__


_FontNamesProxy = FontNames


class Features:
    """Live view and editor over `font.features` (`classes`, `prefixes`, `features`)."""

    def __init__(self, font: Font) -> None:
        self._font = font

    @property
    def classes(self) -> dict[str, FeatureCodeBlock]:
        """Named OpenType glyph classes (keys without leading `@`)."""
        return dict(self._font._summary()["features"].get("classes") or {})

    @property
    def prefixes(self) -> dict[str, FeatureCodeBlock]:
        """Named OpenType prefixes (lookups and language-system declarations)."""
        return dict(self._font._summary()["features"].get("prefixes") or {})

    @property
    def features(self) -> list[tuple[str, FeatureCodeBlock]]:
        """Ordered list of `(tag, FeatureCodeBlock)` OpenType feature entries."""
        return list(self._font._summary()["features"].get("features") or [])

    def setClass(self, name: str, code: str, *, automatic: bool = False) -> None:
        """Create or update an OpenType feature class (without leading `@`).

        Example:
            ```python
            font.features.setClass("uppercase", "A B C H O")
            ```
        """
        self._font._backend.set_feature_class(str(name), str(code), bool(automatic))

    def removeClass(self, name: str) -> None:
        """Delete an OpenType feature class by name."""
        self._font._backend.remove_feature_class(str(name))

    def renameClass(self, old_name: str, new_name: str) -> None:
        """Rename an OpenType feature class and update `@class` references across all features, classes, and prefixes."""
        self._font._backend.rename_feature_class(str(old_name), str(new_name))

    def setPrefix(self, name: str, code: str, *, automatic: bool = False) -> None:
        """Create or update an OpenType feature prefix."""
        self._font._backend.set_feature_prefix(str(name), str(code), bool(automatic))

    def removePrefix(self, name: str) -> None:
        """Delete an OpenType feature prefix by name."""
        self._font._backend.remove_feature_prefix(str(name))

    def renamePrefix(self, old_name: str, new_name: str) -> None:
        """Rename an OpenType feature prefix."""
        self._font._backend.rename_feature_prefix(str(old_name), str(new_name))

    def addFeature(
        self, tag: str, code: str, *, automatic: bool = False, index: int | None = None
    ) -> int:
        """Append or insert an OpenType feature entry and return its index.

        Example:
            ```python
            idx = font.features.addFeature("liga", "sub f i by f_i;")
            ```
        """
        return self._font._backend.add_feature(str(tag), str(code), bool(automatic), index)

    def setFeature(
        self,
        index: int,
        *,
        tag: str | None = None,
        code: str | None = None,
        automatic: bool | None = None,
    ) -> None:
        """Update an OpenType feature entry at `index`."""
        self._font._backend.set_feature(int(index), tag=tag, code=code, automatic=automatic)

    def removeFeature(self, index: int) -> None:
        """Delete an OpenType feature entry at `index`."""
        self._font._backend.remove_feature(int(index))

    def reorderFeatures(self, indices: Iterable[int]) -> None:
        """Reorder OpenType feature entries by index permutation."""
        self._font._backend.reorder_features([int(i) for i in indices])

    def to_py(self) -> dict[str, JsonValue]:
        """Return the raw features dictionary."""
        return dict(self._font._summary()["features"])

    def __repr__(self) -> str:
        return repr(self.to_py())

    __str__ = __repr__


_FeaturesProxy = Features


class _HeldItem:
    """An item of a glyph, which a script can hold while it waits.

    Meanwhile a collaborator’s change can rename the glyph or shift the item’s
    place in its list. Every address starts with the glyph’s name, and reading
    that brings the whole address up to date. It never comes to name another
    item: when this one is gone, reading it raises a `LookupError`.
    """

    _font: Font
    _held_name: str
    _epoch: int

    def _held_path(self) -> tuple[str | None, list[str | int]]:
        """The drawing’s id, and the item’s place in it."""
        return None, []

    def _hold_places(self, places: list[int]) -> None:
        """Take over the places of `_held_path` as they are now."""

    @property
    def _glyph_name(self) -> str:
        backend = self._font._backend
        epoch = backend.item_epoch
        if epoch != self._epoch:
            drawing_id, path = self._held_path()
            name, path = backend.follow_item(self._held_name, drawing_id, path, self._epoch)
            self._held_name = str(name)
            self._hold_places([place for place in path if isinstance(place, int)])
            self._epoch = epoch
        return self._held_name

    @_glyph_name.setter
    def _glyph_name(self, value: str) -> None:
        self._held_name = value
        self._epoch = self._font._backend.item_epoch


class _HeldChild(_HeldItem, _FontChild):
    """A held item that can be in a set or a dictionary while it moves."""

    _hash: int | None = None

    def __hash__(self) -> int:
        if self._hash is None:
            item_id = self._data().get("id")
            key = (self._font._backend.identity, item_id) if item_id else self._identity_key()
            self._hash = hash((type(self).__name__, *key))
        return self._hash


class ComponentTransform(_HeldItem):
    """Live decomposed affine transform on a `Component`."""

    def __init__(self, font: Font, glyph_name: str, drawing_id: str, shape_index: int) -> None:
        self._font = font
        self._glyph_name = glyph_name
        self._drawing_id = drawing_id
        self._shape_index = shape_index

    def _held_path(self) -> tuple[str | None, list[str | int]]:
        return self._drawing_id, ["shapes", self._shape_index]

    def _hold_places(self, places: list[int]) -> None:
        [self._shape_index] = places

    def _data(self) -> dict[str, Any]:
        return self._font._drawing_json(self._glyph_name, self._drawing_id)["shapes"][self._shape_index].get("transform") or {}

    def _pair(self, key: str, default: tuple[float, float]) -> list[float]:
        val = self._data().get(key)
        return [float(val[0]), float(val[1])] if val else [default[0], default[1]]

    def _set(self, **kwargs: Any) -> None:
        self._font._backend.set_component_transform(
            self._glyph_name, self._drawing_id, self._shape_index, **kwargs
        )

    @property
    def translation(self) -> list[float]:
        """`[tx, ty]` translation offset in font units."""
        return self._pair("translation", (0.0, 0.0))

    @translation.setter
    def translation(self, value: Sequence[float]) -> None:
        self._set(translation=(float(value[0]), float(value[1])))

    @property
    def scale(self) -> list[float]:
        """`[sx, sy]` scale factors."""
        return self._pair("scale", (1.0, 1.0))

    @scale.setter
    def scale(self, value: Sequence[float]) -> None:
        self._set(scale=(float(value[0]), float(value[1])))

    @property
    def rotation(self) -> float:
        """Rotation angle in radians."""
        return float(self._data().get("rotation", 0.0))

    @rotation.setter
    def rotation(self, value: float) -> None:
        self._set(rotation=float(value))

    @property
    def skew(self) -> list[float]:
        """`[skewX, skewY]` skew angles in radians."""
        return self._pair("skew", (0.0, 0.0))

    @skew.setter
    def skew(self, value: Sequence[float]) -> None:
        self._set(skew=(float(value[0]), float(value[1])))

    def as_dict(self) -> dict[str, list[float] | float]:
        """Return the transform as a plain dictionary."""
        return {
            "translation": self.translation,
            "scale": self.scale,
            "rotation": self.rotation,
            "skew": self.skew,
        }

    to_py = as_dict

    def __repr__(self) -> str:
        return repr(self.as_dict())

    __str__ = __repr__


_TransformProxy = ComponentTransform


class _ShapeProxy(_HeldChild):
    def __init__(self, font: Font, glyph_name: str, drawing_id: str, shape_index: int) -> None:
        self._font = font
        self._glyph_name = glyph_name
        self._drawing_id = drawing_id
        self._shape_index = shape_index

    def _held_path(self) -> tuple[str | None, list[str | int]]:
        return self._drawing_id, ["shapes", self._shape_index]

    def _hold_places(self, places: list[int]) -> None:
        [self._shape_index] = places

    def _data(self) -> dict[str, Any]:
        return self._font._drawing_json(self._glyph_name, self._drawing_id)["shapes"][self._shape_index]

    def _identity_key(self) -> tuple[Any, ...]:
        return (self._font._backend.identity, self._glyph_name, self._drawing_id, self._shape_index)


class Axis(_FontChild):
    """Variation axis in a variable font."""

    def __init__(self, font: Font, axis_tag: str) -> None:
        self._font = font
        self._tag = axis_tag

    def _data(self) -> dict[str, Any]:
        for ax in self._font._summary()["axes"]:
            if ax.get("tag") == self._tag or ax.get("id") == self._tag:
                return ax
        raise KeyError(f"Axis '{self._tag}' not found")

    def parent(self) -> Font:
        """Return the parent `Font`."""
        return self._font

    @property
    def id(self) -> str:
        return str(self._data().get("id") or self._tag)

    @property
    def tag(self) -> str:
        """4-character OpenType axis tag (e.g. `'wght'`, `'wdth'`). Renaming rewrites station/instance/drawing locations."""
        return str(self._data()["tag"])

    @tag.setter
    def tag(self, value: str) -> None:
        new_tag = str(value)
        self._font._backend.update_axis(self._tag, tag=new_tag)
        self._tag = new_tag

    def _set_name_lang(self, lang: str, val: str | None) -> None:
        cur = dict(self._data().get("name") or {})
        if val is None:
            cur.pop(lang, None)
        else:
            cur[lang] = str(val)
        self._font._backend.update_axis(self._tag, name=cur)

    @property
    def name(self) -> dict[str, str]:
        """Localized axis name dict (e.g. `axis.name["dflt"] = "Weight"`)."""
        return _AttrDictProxy(  # type: ignore[return-value]
            read_fn=lambda: self._data().get("name") or {},
            write_fn=lambda lang, val: self._set_name_lang(lang, str(val)),
            delete_fn=lambda lang: self._set_name_lang(lang, None),
        )

    @name.setter
    def name(self, value: str | dict[str, str]) -> None:
        name_dict = {"dflt": str(value)} if isinstance(value, str) else {str(k): str(v) for k, v in value.items()}
        self._font._backend.update_axis(self._tag, name=name_dict)

    @property
    def min(self) -> float | None:
        """Minimum axis value in **userspace** coordinates."""
        val = self._data().get("min")
        return None if val is None else float(val)

    @min.setter
    def min(self, value: float) -> None:
        self._font._backend.update_axis(self._tag, min=float(value))

    @property
    def default(self) -> float | None:
        """Default axis value in **userspace** coordinates."""
        val = self._data().get("default")
        return None if val is None else float(val)

    @default.setter
    def default(self, value: float) -> None:
        self._font._backend.update_axis(self._tag, default=float(value))

    @property
    def max(self) -> float | None:
        """Maximum axis value in **userspace** coordinates."""
        val = self._data().get("max")
        return None if val is None else float(val)

    @max.setter
    def max(self, value: float) -> None:
        self._font._backend.update_axis(self._tag, max=float(value))

    @property
    def hidden(self) -> bool:
        """Whether this axis is hidden in user-facing font menus."""
        return bool(self._data().get("hidden", False))

    @hidden.setter
    def hidden(self, value: bool) -> None:
        self._font._backend.update_axis(self._tag, hidden=bool(value))

    @property
    def map(self) -> list[tuple[float, float]] | None:
        """Optional piecewise-linear `[(userspace, designspace), ...]` axis mapping (`avar`)."""
        raw = self._data().get("map")
        if raw is None:
            return None
        return [(float(pair[0]), float(pair[1])) for pair in raw]

    @map.setter
    def map(self, value: Iterable[tuple[float, float]] | None) -> None:
        pairs = None if value is None else [[float(u), float(d)] for u, d in value]
        self._font._backend.update_axis(self._tag, map=pairs)

    def delete(self) -> None:
        """Remove this axis from the parent font."""
        self._font.removeAxis(self.tag)

    def _identity_key(self) -> tuple[Any, ...]:
        return (self._font._backend.identity, self._tag)

    def __repr__(self) -> str:
        d = self._data()
        lo = _format_repr_number(d["min"]) if d.get("min") is not None else "?"
        df = _format_repr_number(d["default"]) if d.get("default") is not None else "?"
        hi = _format_repr_number(d["max"]) if d.get("max") is not None else "?"
        return f'<Axis "{_format_repr_name(d.get("name"))}" tag="{self.tag}" {lo}-{df}-{hi}>'


class Guide(_ModelBase):
    """Guideline attached to a `Drawing` or `Station`."""

    def __init__(
        self,
        data: dict[str, Any],
        *,
        owner: Drawing | Station | None = None,
        index: int | None = None,
    ) -> None:
        self._data_dict = data
        self._owner = owner
        self._guide_index = index

    @property
    def _guide_index(self) -> int | None:
        """Its place in the owner’s list; like `_HeldItem`, it follows its item."""
        if self._owner is None or self._held_index is None:
            return self._held_index
        backend = self._owner._font._backend
        epoch = backend.item_epoch
        if epoch != self._epoch:
            in_drawing = isinstance(self._owner, Drawing)
            _, path = backend.follow_item(
                self._held_owner_name if in_drawing else None,
                self._owner._id,
                ["guides", self._held_index],
                self._epoch,
            )
            self._guide_index = path[1]
        return self._held_index

    @_guide_index.setter
    def _guide_index(self, value: int | None) -> None:
        self._held_index = value
        if self._owner is not None:
            self._held_owner_name = getattr(self._owner, "_glyph_name", None)
            self._epoch = self._owner._font._backend.item_epoch

    def _get_backend(self) -> ModelBackend:
        if self._owner is not None:
            return self._owner._get_backend()
        raise AttributeError("Detached Guide has no backend")

    def parent(self) -> Drawing | Station | None:
        """Return the owning `Drawing` or `Station`, if known."""
        return self._owner

    def _live_data(self) -> dict[str, Any]:
        if self._owner is not None and self._guide_index is not None:
            guides = self._owner._data().get("guides") or []
            if 0 <= self._guide_index < len(guides):
                return guides[self._guide_index]
        return self._data_dict

    def _update(self, **kwargs: Any) -> None:
        if self._owner is None or self._guide_index is None:
            raise RuntimeError("Cannot mutate a detached Guide")
        if isinstance(self._owner, Station):
            self._owner._font._backend.update_station_guide(
                self._owner._id, self._guide_index, **kwargs
            )
        elif isinstance(self._owner, Drawing):
            self._owner._font._backend.update_drawing_guide(
                self._owner._glyph_name, self._owner._id, self._guide_index, **kwargs
            )
        else:
            raise RuntimeError("Unknown Guide owner")

    @property
    def id(self) -> str | None:
        return self._live_data().get("id")

    @property
    def name(self) -> str | None:
        return self._live_data().get("name")

    @name.setter
    def name(self, value: str | None) -> None:
        self._update(name=None if value is None else str(value))

    @property
    def pos(self) -> GuidePosition | None:
        """2D position and angle (`{"x": ..., "y": ..., "angle": ...}`)."""
        return self._live_data().get("pos")

    @pos.setter
    def pos(self, value: GuidePosition) -> None:
        self._update(
            x=float(value["x"]) if "x" in value else None,
            y=float(value["y"]) if "y" in value else None,
            angle=float(value["angle"]) if "angle" in value else None,
        )

    @property
    def color(self) -> GuideColor | None:
        """Optional RGBA guide color (`{"r": 0..255, "g": 0..255, "b": 0..255, "a": 0..255}`)."""
        return self._live_data().get("color")

    @color.setter
    def color(self, value: GuideColor | None) -> None:
        self._update(color=value)

    def _identity_key(self) -> tuple[Any, ...]:
        if self.id:
            return (self.id,)
        return (json.dumps(self._data_dict, sort_keys=True),)

    def __repr__(self) -> str:
        name = f' "{self.name}"' if self.name else ""
        pos = self.pos if isinstance(self.pos, dict) else {}
        x, y, angle = pos.get("x", 0), pos.get("y", 0), pos.get("angle", 0)
        angle_str = _format_repr_number(angle)
        angle_text = f" angle={angle_str}°" if angle_str != "0" else ""
        return f"<Guide{name} ({_format_repr_number(x)}, {_format_repr_number(y)}){angle_text}>"


class Station(_FontChild):
    """A station: a font-wide named location in the designspace carrying metrics, kerning, and guides."""

    def __init__(self, font: Font, station_id: str) -> None:
        self._font = font
        self._id = station_id

    def _data(self) -> dict[str, Any]:
        for st in self._font._summary()["stations"]:
            if st.get("id") == self._id:
                return st
        raise KeyError(f"Station '{self._id}' not found")

    def parent(self) -> Font:
        """Return the parent `Font`."""
        return self._font

    @property
    def id(self) -> str:
        return self._id

    @property
    def name(self) -> dict[str, str]:
        """Live localized station name dict (mutated in-place: `station.name["dflt"] = "Bold"`, `del station.name["de"]`)."""
        setter = getattr(self._font._backend, "set_station_name", None)
        return _AttrDictProxy(  # type: ignore[return-value]
            read_fn=lambda: self._data().get("name") or {},
            write_fn=(lambda lang, val: setter(self._id, lang, str(val))) if callable(setter) else None,
            delete_fn=(lambda lang: setter(self._id, lang, None)) if callable(setter) else None,
        )

    def _set_location_coord(self, tag: str, coord: float) -> None:
        cur = dict(self._data().get("location") or {})
        cur[str(tag)] = float(coord)
        self.location = cur

    @property
    def location(self) -> dict[str, float]:
        """Designspace coordinates of this station (e.g. `{"wght": 700.0}`)."""
        return _AttrDictProxy(  # type: ignore[return-value]
            read_fn=lambda: self._data().get("location") or {},
            write_fn=self._set_location_coord,
        )

    @location.setter
    def location(self, value: dict[str, float]) -> None:
        self._font._backend.set_station_location(
            self._id, [(str(k), float(v)) for k, v in value.items()]
        )

    @property
    def metrics(self) -> dict[str, int]:
        """Live per-station vertical metrics dict (mutated in-place: `station.metrics["XHeight"] = 520`, `del station.metrics["CapHeight"]`). Standard keys: `XHeight`, `CapHeight`, `Ascender`, `Descender`, `ItalicAngle`, `HheaAscender`, `HheaDescender`, `HheaLineGap`, `TypoAscender`, `TypoDescender`, `TypoLineGap`, `WinAscent`, `WinDescent`, `UnderlinePosition`, `UnderlineThickness`, `StrikeoutPosition`, `StrikeoutSize`."""
        return _AttrDictProxy(  # type: ignore[return-value]
            read_fn=lambda: self._data().get("metrics") or {},
            write_fn=lambda k, v: self._font._backend.set_station_metric(self._id, k, int(round(float(v)))),
            delete_fn=lambda k: self._font._backend.set_station_metric(self._id, k, None),
        )

    def resolveKerning(self, first: str, second: str, *, rtl: bool = False) -> float | None:
        """Resolve the effective kerning value for `(first, second)` on this station, falling back to `@group` pairs."""
        return self._font._backend.resolve_kerning_pair(self._id, str(first), str(second), bool(rtl))

    @property
    def guides(self) -> _DeletableSequence[Guide]:
        """Guidelines attached to this station."""
        return _DeletableSequence(
            lambda: [
                Guide(g, owner=self, index=i)
                for i, g in enumerate(self._data().get("guides") or [])
            ],
            self.removeGuide,
        )

    def findGuide(self, guide_name: str) -> Guide | None:
        """Find a guide on this station by name."""
        for guide in self.guides:
            if guide.name == guide_name:
                return guide
        return None

    def addGuide(
        self,
        pos: GuidePosition,
        name: str | None = None,
        color: GuideColor | None = None,
    ) -> Guide:
        """Add a new guide to this station.

        Example:
            ```python
            station.addGuide({"x": 0, "y": 500, "angle": 0}, name="x-height")
            ```
        """
        _ = color
        x = float(pos.get("x", 0.0))
        y = float(pos.get("y", 0.0))
        angle = float(pos.get("angle", 0.0))
        self._font._backend.add_station_guide(self._id, x, y, angle, name)
        guides = self._data().get("guides") or []
        return Guide(guides[-1], owner=self, index=len(guides) - 1)

    def removeGuide(self, index: int) -> None:
        """Remove a guide at the specified index."""
        self._font._backend.remove_station_guide(self._id, int(index))

    def _kerning_proxy(
        self, field: str, setter: Callable[[str, str, int | None], None]
    ) -> _AttrDictProxy:
        return _AttrDictProxy(
            read_fn=lambda: self._data().get(field) or {},
            write_fn=lambda k, v: setter(self._id, k, int(round(float(v)))),
            delete_fn=lambda k: setter(self._id, k, None),
            normalize_key=_normalize_kerning_key,
        )

    @property
    def kerning(self) -> dict[str, int]:
        """Live LTR kerning pairs dict mutated in-place (`station.kerning["A:V"] = -40` or `station.kerning[("A", "V")] = -40`; `del station.kerning["A:V"]`; prefix groups with `@`)."""
        return self._kerning_proxy("kerning", self._font._backend.set_kerning_pair)  # type: ignore[return-value]

    @property
    def kerning_rtl(self) -> dict[str, int]:
        """Live RTL kerning pairs dict mutated in-place (`station.kerning_rtl["reh-ar:alef-ar"] = -60`; `del` to remove; prefix groups with `@`)."""
        return self._kerning_proxy("kerning_rtl", self._font._backend.set_kerning_rtl_pair)  # type: ignore[return-value]

    def reinterpolateDrawings(self) -> ReinterpolateStationResult:
        """Reinterpolate every non-background drawing belonging to this station from the remaining stations."""
        return self._font._backend.reinterpolate_station(self._id)

    def delete(self) -> RemoveStationsResult:
        """Remove this station and its drawings from the parent font."""
        return self._font.removeStation(self._id)

    def _identity_key(self) -> tuple[Any, ...]:
        return (self._font._backend.identity, self._id)

    def __repr__(self) -> str:
        d = self._data()
        loc = _format_repr_location(d.get("location"))
        return f'<Station "{_format_repr_name(d.get("name"))}" id="{self.id}"{" " + loc if loc else ""}>'


class Instance(_FontChild):
    """Named instance in a variable font."""

    def __init__(self, font: Font, instance_id: str) -> None:
        self._font = font
        self._id = instance_id

    def _data(self) -> dict[str, Any]:
        for inst in self._font._summary()["instances"]:
            if inst.get("id") == self._id:
                return inst
        raise KeyError(f"Instance '{self._id}' not found")

    def parent(self) -> Font:
        """Return the parent `Font`."""
        return self._font

    @property
    def id(self) -> str:
        return self._id

    def _set_name_lang(self, lang: str, val: str | None) -> None:
        cur = dict(self._data().get("name") or {})
        if val is None:
            cur.pop(lang, None)
        else:
            cur[lang] = str(val)
        self._font._backend.update_instance(self._id, name=cur)

    @property
    def name(self) -> dict[str, str]:
        """Localized instance name dict (e.g. `instance.name["dflt"] = "Bold"`)."""
        return _AttrDictProxy(  # type: ignore[return-value]
            read_fn=lambda: self._data().get("name") or {},
            write_fn=lambda lang, val: self._set_name_lang(lang, str(val)),
            delete_fn=lambda lang: self._set_name_lang(lang, None),
        )

    @name.setter
    def name(self, value: str | dict[str, str]) -> None:
        name_dict = {"dflt": str(value)} if isinstance(value, str) else {str(k): str(v) for k, v in value.items()}
        self._font._backend.update_instance(self._id, name=name_dict)

    def _set_location_coord(self, tag: str, coord: float) -> None:
        cur = dict(self._data().get("location") or {})
        cur[str(tag)] = float(coord)
        self.location = cur

    @property
    def location(self) -> dict[str, float]:
        """Designspace coordinates of this named instance (e.g. `{"wght": 700.0}`)."""
        return _AttrDictProxy(  # type: ignore[return-value]
            read_fn=lambda: self._data().get("location") or {},
            write_fn=self._set_location_coord,
        )

    @location.setter
    def location(self, value: dict[str, float]) -> None:
        self._font._backend.update_instance(
            self._id, location=[(str(k), float(v)) for k, v in value.items()]
        )

    @property
    def linked_style(self) -> str | None:
        return self._data().get("linked_style")

    @linked_style.setter
    def linked_style(self, value: str | None) -> None:
        self._font._backend.update_instance(
            self._id, linked_style=None if value is None else str(value)
        )

    def delete(self) -> None:
        """Remove this named instance from the parent font."""
        self._font.removeInstance(self._id)

    def _identity_key(self) -> tuple[Any, ...]:
        return (self._font._backend.identity, self._id)

    def __repr__(self) -> str:
        d = self._data()
        loc = _format_repr_location(d.get("location"))
        return f'<Instance "{_format_repr_name(d.get("name"))}"{" " + loc if loc else ""}>'


class Node(_HeldChild):
    """Point in a `Path`."""

    def __init__(self, font: Font, glyph_name: str, drawing_id: str, shape_index: int, node_index: int) -> None:
        self._font = font
        self._glyph_name = glyph_name
        self._drawing_id = drawing_id
        self._shape_index = shape_index
        self._node_index = node_index

    def _held_path(self) -> tuple[str | None, list[str | int]]:
        return self._drawing_id, ["shapes", self._shape_index, "nodes", self._node_index]

    def _hold_places(self, places: list[int]) -> None:
        self._shape_index, self._node_index = places

    def _data(self) -> dict[str, Any]:
        return self._font._drawing_json(self._glyph_name, self._drawing_id)["shapes"][self._shape_index]["nodes"][self._node_index]

    def _set_pos(self, x: float, y: float) -> None:
        self._font._backend.set_node_position(
            self._glyph_name, self._drawing_id, self._shape_index, self._node_index, float(x), float(y)
        )

    def parent(self) -> Path:
        """Return the owning `Path`."""
        return Path(self._font, self._glyph_name, self._drawing_id, self._shape_index)

    @property
    def id(self) -> str | None:
        """Stable node identifier."""
        return self._data().get("id")

    @property
    def x(self) -> float:
        """Horizontal coordinate in font units."""
        return float(self._data()["x"])

    @x.setter
    def x(self, value: float) -> None:
        self._set_pos(value, self.y)

    @property
    def y(self) -> float:
        """Vertical coordinate in font units."""
        return float(self._data()["y"])

    @y.setter
    def y(self, value: float) -> None:
        self._set_pos(self.x, value)

    @property
    def nodetype(self) -> NodeType:
        """Babelfont node type (`'Move'`, `'Line'`, `'OffCurve'`, `'Curve'`, `'QCurve'`)."""
        return self._data()["nodetype"]

    @nodetype.setter
    def nodetype(self, value: NodeType) -> None:
        self._font._backend.set_node_attributes(
            self._glyph_name, self._drawing_id, self._shape_index, self._node_index, nodetype=str(value)
        )

    @property
    def smooth(self) -> bool:
        """Whether this on-curve node has a smooth tangent connection."""
        return bool(self._data().get("smooth", False))

    @smooth.setter
    def smooth(self, value: bool) -> None:
        self._font._backend.set_node_attributes(
            self._glyph_name, self._drawing_id, self._shape_index, self._node_index, smooth=bool(value)
        )

    def _raw_pen_points(self) -> list[dict[str, Any]]:
        fs = self._data().get("format_specific") or {}
        ud = fs.get("com.schriftgestalt.Glyphs.userData")
        if not isinstance(ud, dict):
            return []
        arr = ud.get("penPoints")
        if not isinstance(arr, list):
            return []
        out: list[dict[str, Any]] = []
        for item in arr:
            if not isinstance(item, dict):
                continue
            entry: dict[str, Any] = {"t": max(0.0, min(1.0, float(item.get("t", 0.0))))}
            if isinstance(item.get("width"), (int, float)) and item["width"] > 0:
                entry["width"] = float(item["width"])
            if isinstance(item.get("height"), (int, float)) and item["height"] > 0:
                entry["height"] = float(item["height"])
            if isinstance(item.get("angle"), (int, float)) and abs(float(item["angle"])) > 1e-6:
                entry["angle"] = float(item["angle"])
            if isinstance(item.get("strokePos"), (int, float)):
                entry["strokePos"] = max(0.0, min(1.0, float(item["strokePos"])))
            for prog_key in ("progIn", "progOut"):
                prog_val = item.get(prog_key)
                if isinstance(prog_val, (int, float)):
                    clamped = max(0.0, min(4.0, float(prog_val)))
                    if abs(clamped - 1.0) > 1e-6:
                        entry[prog_key] = clamped
            out.append(entry)
        out.sort(key=lambda e: e["t"])
        return out

    def _write_pen_points(self, specs: list[dict[str, Any]]) -> None:
        sorted_specs = sorted(specs, key=lambda e: float(e.get("t", 0.0)))
        payload = None if not sorted_specs else json.dumps(sorted_specs)
        self._font._backend.set_node_pen_points_json(
            self._glyph_name, self._drawing_id, self._shape_index, self._node_index, payload
        )

    @property
    def penPoints(self) -> list[PenPoint]:
        """Glyphs 4 pen points attached to this node and its incoming segment, sorted by `t`."""
        return [PenPoint(self, i) for i in range(len(self._raw_pen_points()))]

    @property
    def penPoint(self) -> PenPoint | None:
        """The pen point sitting directly on this node (`t == 1.0`), if any."""
        for i, spec in enumerate(self._raw_pen_points()):
            if abs(float(spec.get("t", 0.0)) - 1.0) < 1e-5:
                return PenPoint(self, i)
        return None

    def addPenPoint(
        self,
        options: PenPointOptions | None = None,
        *,
        t: float | None = None,
        width: float | None = None,
        height: float | None = None,
        angle: float | None = None,
        position: float | None = None,
        progIn: float | None = None,
        progOut: float | None = None,
    ) -> PenPoint:
        """Add or update a Glyphs 4 pen point along this node’s incoming segment."""
        if self.nodetype == "OffCurve":
            raise ValueError("Pen points can only be attached to on-curve nodes.")
        merged = dict(options or {})
        if t is not None:
            merged["t"] = t
        elif "t" not in merged:
            merged["t"] = 1.0
        if width is not None:
            merged["width"] = width
        if height is not None:
            merged["height"] = height
        if angle is not None:
            merged["angle"] = angle
        if position is not None:
            merged["position"] = position
        if progIn is not None:
            merged["progIn"] = progIn
        if progOut is not None:
            merged["progOut"] = progOut
        tv = max(0.0, min(1.0, float(merged.get("t", 1.0))))
        entry: dict[str, Any] = {"t": round(tv, 6)}
        if merged.get("width") is not None and float(merged["width"]) > 0:
            entry["width"] = float(merged["width"])
        if merged.get("height") is not None and float(merged["height"]) > 0:
            entry["height"] = float(merged["height"])
        if merged.get("angle") is not None and abs(float(merged["angle"])) > 1e-6:
            entry["angle"] = float(merged["angle"])
        if merged.get("position") is not None:
            entry["strokePos"] = max(0.0, min(1.0, float(merged["position"])))
        if merged.get("progIn") is not None:
            pi = max(0.0, min(4.0, float(merged["progIn"])))
            if abs(pi - 1.0) > 1e-6:
                entry["progIn"] = pi
        if merged.get("progOut") is not None:
            po = max(0.0, min(4.0, float(merged["progOut"])))
            if abs(po - 1.0) > 1e-6:
                entry["progOut"] = po
        specs = self._raw_pen_points()
        existing = next((i for i, s in enumerate(specs) if abs(s["t"] - tv) < 1e-5), None)
        if existing is not None:
            specs[existing] = entry
        else:
            specs.append(entry)
        specs.sort(key=lambda e: e["t"])
        self._write_pen_points(specs)
        final_idx = next((i for i, s in enumerate(specs) if abs(s["t"] - tv) < 1e-5), 0)
        return PenPoint(self, final_idx)

    def removePenPoint(self, index_or_pp: int | PenPoint) -> None:
        """Remove a pen point by index or `PenPoint` reference."""
        idx = index_or_pp._index if isinstance(index_or_pp, PenPoint) else int(index_or_pp)
        specs = self._raw_pen_points()
        if 0 <= idx < len(specs):
            specs.pop(idx)
            self._write_pen_points(specs)

    def clearPenPoints(self) -> None:
        """Remove all pen points attached to this node."""
        if self._raw_pen_points():
            self._write_pen_points([])

    def _identity_key(self) -> tuple[Any, ...]:
        return (
            self._font._backend.identity,
            self._glyph_name,
            self._drawing_id,
            self._shape_index,
            self._node_index,
        )

    def __repr__(self) -> str:
        d = self._data()
        smooth = " smooth" if d.get("smooth", False) else ""
        return f"<Node ({_format_repr_number(d['x'])}, {_format_repr_number(d['y'])}) {d['nodetype']}{smooth}>"


class PenPoint:
    """Glyphs 4 pen point attached to a `Node` (`node.penPoint` / `node.penPoints`)."""

    def __init__(self, node: Node, index: int) -> None:
        self._node = node
        self._index = index

    def parent(self) -> Node:
        """Return the owning `Node`."""
        return self._node

    def _read(self) -> dict[str, Any] | None:
        specs = self._node._raw_pen_points()
        return specs[self._index] if 0 <= self._index < len(specs) else None

    def _update(self, **updates: Any) -> None:
        specs = self._node._raw_pen_points()
        if not (0 <= self._index < len(specs)):
            return
        cur = dict(specs[self._index])
        if "t" in updates and updates["t"] is not None:
            cur["t"] = round(max(0.0, min(1.0, float(updates["t"]))), 6)
        if "width" in updates:
            w = updates["width"]
            if w is None or float(w) <= 0:
                cur.pop("width", None)
            else:
                cur["width"] = float(w)
        if "height" in updates:
            h = updates["height"]
            if h is None or float(h) <= 0:
                cur.pop("height", None)
            else:
                cur["height"] = float(h)
        if "angle" in updates:
            a = updates["angle"]
            if a is None or abs(float(a)) < 1e-6:
                cur.pop("angle", None)
            else:
                cur["angle"] = float(a)
        if "position" in updates:
            p = updates["position"]
            if p is None:
                cur.pop("strokePos", None)
            else:
                cur["strokePos"] = max(0.0, min(1.0, float(p)))
        if "progIn" in updates:
            pi = updates["progIn"]
            if pi is None or abs(float(pi) - 1.0) < 1e-6:
                cur.pop("progIn", None)
            else:
                cur["progIn"] = max(0.0, min(4.0, float(pi)))
        if "progOut" in updates:
            po = updates["progOut"]
            if po is None or abs(float(po) - 1.0) < 1e-6:
                cur.pop("progOut", None)
            else:
                cur["progOut"] = max(0.0, min(4.0, float(po)))
        specs[self._index] = cur
        specs.sort(key=lambda e: float(e.get("t", 0.0)))
        for idx, spec in enumerate(specs):
            if spec is cur:
                self._index = idx
                break
        self._node._write_pen_points(specs)

    @property
    def t(self) -> float:
        """Curve parameter along the node’s incoming segment in `0.0..1.0` (`1.0` sits directly on the node)."""
        r = self._read()
        return float(r["t"]) if r is not None else 0.0

    @t.setter
    def t(self, value: float) -> None:
        self._update(t=value)

    @property
    def width(self) -> float | None:
        """Stroke width in font units at this pen point."""
        r = self._read()
        return float(r["width"]) if r is not None and "width" in r else None

    @width.setter
    def width(self, value: float | None) -> None:
        self._update(width=value)

    @property
    def height(self) -> float | None:
        """Optional calligraphic nib height in font units."""
        r = self._read()
        return float(r["height"]) if r is not None and "height" in r else None

    @height.setter
    def height(self, value: float | None) -> None:
        self._update(height=value)

    @property
    def angle(self) -> float:
        """Nib angle in **degrees**."""
        r = self._read()
        return float(r["angle"]) if r is not None and "angle" in r else 0.0

    @angle.setter
    def angle(self, value: float | None) -> None:
        self._update(angle=value)

    @property
    def position(self) -> float | None:
        """Stroke alignment across the skeleton (`0.0` = left/inside, `0.5` = center, `1.0` = right/outside)."""
        r = self._read()
        return float(r["strokePos"]) if r is not None and "strokePos" in r else None

    @position.setter
    def position(self, value: float | None) -> None:
        self._update(position=value)

    @property
    def progIn(self) -> float:
        """Incoming width-transition progression exponent (default `1.0` = linear)."""
        r = self._read()
        return float(r["progIn"]) if r is not None and "progIn" in r else 1.0

    @progIn.setter
    def progIn(self, value: float | None) -> None:
        self._update(progIn=value)

    @property
    def progOut(self) -> float:
        """Outgoing width-transition progression exponent (default `1.0` = linear)."""
        r = self._read()
        return float(r["progOut"]) if r is not None and "progOut" in r else 1.0

    @progOut.setter
    def progOut(self, value: float | None) -> None:
        self._update(progOut=value)

    def set(
        self,
        options: PenPointOptions | None = None,
        *,
        t: float | None = None,
        width: float | None = None,
        height: float | None = None,
        angle: float | None = None,
        position: float | None = None,
        progIn: float | None = None,
        progOut: float | None = None,
    ) -> None:
        """Update multiple pen-point properties in one edit."""
        merged: dict[str, Any] = dict(options or {})
        for k, v in (
            ("t", t),
            ("width", width),
            ("height", height),
            ("angle", angle),
            ("position", position),
            ("progIn", progIn),
            ("progOut", progOut),
        ):
            if v is not None:
                merged[k] = v
        self._update(**merged)

    def remove(self) -> None:
        """Remove this pen point from its owning node."""
        self._node.removePenPoint(self._index)

    def __repr__(self) -> str:
        r = self._read()
        if r is None:
            return "<PenPoint removed>"
        parts = [f"t={_format_repr_number(r['t'])}"]
        if "width" in r:
            parts.append(f"width={_format_repr_number(r['width'])}")
        if "height" in r:
            parts.append(f"height={_format_repr_number(r['height'])}")
        if "angle" in r:
            parts.append(f"angle={_format_repr_number(r['angle'])}")
        if "strokePos" in r:
            parts.append(f"position={_format_repr_number(r['strokePos'])}")
        return f"<PenPoint {' '.join(parts)}>"

    __str__ = __repr__


_GLYPHS_ATTR_KEY = "com.schriftgestalt.Glyphs.attr"
_FIP001_BOOLEAN_KEY = "fip001-boolean"
_CAP_NAMES: tuple[str, ...] = ("butt", "round", "roundInscribed", "square")
_JOIN_NAMES: tuple[str, ...] = ("miter", "round", "bevel")


def _cap_code_to_name(code: Any) -> str:
    try:
        idx = int(round(float(code)))
    except (TypeError, ValueError):
        return "butt"
    return _CAP_NAMES[idx] if 0 <= idx < len(_CAP_NAMES) else "butt"


def _cap_name_to_code(value: str | int) -> int:
    if isinstance(value, (int, float)) and not isinstance(value, bool):
        r = int(round(value))
        return r if r in (0, 1, 2, 3) else 0
    norm = str(value).strip().lower()
    if norm in ("round", "1"):
        return 1
    if norm in ("roundinscribed", "round_inscribed", "round-inscribed", "2"):
        return 2
    if norm in ("square", "3"):
        return 3
    if norm in ("butt", "flat", "0"):
        return 0
    raise ValueError(
        f'Invalid stroke cap style: {value!r}. Expected "butt", "round", "roundInscribed", or "square".'
    )


def _join_code_to_name(code: Any) -> str:
    try:
        idx = int(round(float(code)))
    except (TypeError, ValueError):
        return "miter"
    return _JOIN_NAMES[idx] if 0 <= idx < len(_JOIN_NAMES) else "miter"


def _join_name_to_code(value: str | int) -> int:
    if isinstance(value, (int, float)) and not isinstance(value, bool):
        r = int(round(value))
        return r if r in (0, 1, 2) else 0
    norm = str(value).strip().lower()
    if norm in ("round", "1"):
        return 1
    if norm in ("bevel", "2"):
        return 2
    if norm in ("miter", "0"):
        return 0
    raise ValueError(
        f'Invalid stroke join style: {value!r}. Expected "miter", "round", or "bevel".'
    )


def _stroke_options_to_patch(options: dict[str, Any]) -> dict[str, Any]:
    patch: dict[str, Any] = {}
    if "width" in options:
        patch["strokeWidth"] = options["width"]
    if "height" in options:
        patch["strokeHeight"] = options["height"]
    if "position" in options:
        patch["strokePos"] = options["position"]
    if "cap" in options:
        code = None if options["cap"] is None else _cap_name_to_code(options["cap"])
        patch["lineCapStart"] = code
        patch["lineCapEnd"] = code
    if "capStart" in options:
        patch["lineCapStart"] = (
            None if options["capStart"] is None else _cap_name_to_code(options["capStart"])
        )
    if "capEnd" in options:
        patch["lineCapEnd"] = (
            None if options["capEnd"] is None else _cap_name_to_code(options["capEnd"])
        )
    if "join" in options:
        patch["lineJoin"] = (
            None if options["join"] is None else _join_name_to_code(options["join"])
        )
    return patch


class PathStroke:
    """Live Glyphs 3 stroke settings on a `Path` (`path.stroke`)."""

    def __init__(self, path: Path) -> None:
        self._path = path

    def parent(self) -> Path:
        """Return the owning `Path`."""
        return self._path

    def _attr(self) -> dict[str, Any]:
        fs = self._path._data().get("format_specific") or {}
        attr = fs.get(_GLYPHS_ATTR_KEY)
        return attr if isinstance(attr, dict) else {}

    def _apply(self, patch: dict[str, Any] | None) -> None:
        self._path._font._backend.set_path_stroke_json(
            self._path._glyph_name,
            self._path._drawing_id,
            self._path._shape_index,
            None if patch is None else json.dumps(patch),
        )

    @property
    def enabled(self) -> bool:
        return self.width is not None

    def __bool__(self) -> bool:
        return self.enabled

    @property
    def width(self) -> float | None:
        raw = self._attr().get("strokeWidth")
        if isinstance(raw, (int, float)) and not isinstance(raw, bool) and raw > 0:
            return float(raw)
        return None

    @width.setter
    def width(self, value: float | None) -> None:
        if value is None or float(value) <= 0:
            self._apply(None)
        else:
            self._apply({"strokeWidth": float(value)})

    @property
    def height(self) -> float | None:
        raw = self._attr().get("strokeHeight")
        if isinstance(raw, (int, float)) and not isinstance(raw, bool) and raw > 0:
            return float(raw)
        return None

    @height.setter
    def height(self, value: float | None) -> None:
        self._apply({"strokeHeight": None if value is None else float(value)})

    @property
    def position(self) -> float:
        """Stroke alignment across the skeleton (`0.0` = left/inside, `0.5` = center, `1.0` = right/outside)."""
        raw = self._attr().get("strokePos")
        if isinstance(raw, (int, float)) and not isinstance(raw, bool):
            return float(raw)
        return 0.5

    @position.setter
    def position(self, value: float) -> None:
        self._apply({"strokePos": float(value)})

    @property
    def capStart(self) -> StrokeCapStyle:
        """Start cap style (`'butt'`, `'round'`, `'roundInscribed'`, `'square'`)."""
        return _cap_code_to_name(self._attr().get("lineCapStart", 0))  # type: ignore[return-value]

    @capStart.setter
    def capStart(self, value: StrokeCapStyle | int) -> None:
        self._apply({"lineCapStart": _cap_name_to_code(value)})

    @property
    def capEnd(self) -> StrokeCapStyle:
        """End cap style (`'butt'`, `'round'`, `'roundInscribed'`, `'square'`)."""
        return _cap_code_to_name(self._attr().get("lineCapEnd", 0))  # type: ignore[return-value]

    @capEnd.setter
    def capEnd(self, value: StrokeCapStyle | int) -> None:
        self._apply({"lineCapEnd": _cap_name_to_code(value)})

    @property
    def join(self) -> StrokeJoinStyle:
        """Corner join style (`'miter'`, `'round'`, `'bevel'`)."""
        return _join_code_to_name(self._attr().get("lineJoin", 0))  # type: ignore[return-value]

    @join.setter
    def join(self, value: StrokeJoinStyle | int) -> None:
        self._apply({"lineJoin": _join_name_to_code(value)})

    def set(
        self,
        options: PathStrokeOptions | None = None,
        *,
        width: float | None = None,
        height: float | None = None,
        position: float | None = None,
        capStart: StrokeCapStyle | int | None = None,
        capEnd: StrokeCapStyle | int | None = None,
        join: StrokeJoinStyle | int | None = None,
    ) -> None:
        """Update multiple stroke properties in a single edit.

        Example:
            ```python
            path.stroke.set(width=40, capStart="round", capEnd="round", join="round")
            ```
        """
        kw: dict[str, Any] = {}
        for k, v in (
            ("width", width),
            ("height", height),
            ("position", position),
            ("capStart", capStart),
            ("capEnd", capEnd),
            ("join", join),
        ):
            if v is not None:
                kw[k] = v
        if options is None and not kw:
            self._apply(None)
            return
        merged: dict[str, Any] = dict(options or {})
        merged.update(kw)
        self._apply(_stroke_options_to_patch(merged))

    def clear(self) -> None:
        """Remove all stroke attributes from this path."""
        self._apply(None)

    def expand(self, removeOverlaps: bool = False) -> list[Path]:
        """Bake this stroked path into editable closed contours on its parent drawing."""
        count = self._path._font._backend.expand_path_stroke(
            self._path._glyph_name,
            self._path._drawing_id,
            self._path._shape_index,
            bool(removeOverlaps),
        )
        return [
            Path(
                self._path._font,
                self._path._glyph_name,
                self._path._drawing_id,
                self._path._shape_index + offset,
            )
            for offset in range(count)
        ]

    def __repr__(self) -> str:
        if not self.enabled:
            return "<PathStroke disabled>"
        h = f", height={_format_repr_number(self.height)}" if self.height is not None else ""
        return (
            f"<PathStroke width={_format_repr_number(self.width or 0)}{h}"
            f" position={_format_repr_number(self.position)}"
            f" capStart={self.capStart!r} capEnd={self.capEnd!r} join={self.join!r}>"
        )

    __str__ = __repr__


class PathBoolean:
    """Non-destructive FIP001 boolean settings on a `Path` (`path.boolean`)."""

    def __init__(self, path: Path) -> None:
        self._path = path

    def parent(self) -> Path:
        """Return the owning `Path`."""
        return self._path

    @property
    def isSubtraction(self) -> bool:
        fs = self._path._data().get("format_specific") or {}
        if fs.get(_FIP001_BOOLEAN_KEY) == "subtraction":
            return True
        attr = fs.get(_GLYPHS_ATTR_KEY)
        return isinstance(attr, dict) and attr.get(_FIP001_BOOLEAN_KEY) == "subtraction"

    @isSubtraction.setter
    def isSubtraction(self, value: bool) -> None:
        self._path._font._backend.set_path_is_subtraction(
            self._path._glyph_name,
            self._path._drawing_id,
            self._path._shape_index,
            bool(value),
        )

    @property
    def operation(self) -> Literal["subtraction"] | None:
        """Active non-destructive FIP001 boolean operation (`'subtraction'` or `None`)."""
        return "subtraction" if self.isSubtraction else None

    @operation.setter
    def operation(self, value: str | None) -> None:
        if value is None:
            self.isSubtraction = False
        elif value == "subtraction":
            self.isSubtraction = True
        else:
            raise ValueError(
                f'Invalid boolean operation: {value!r}. Expected "subtraction" or None.'
            )

    def clear(self) -> None:
        """Clear any FIP001 boolean operation, restoring a normal additive path."""
        self.isSubtraction = False

    def __bool__(self) -> bool:
        return self.operation is not None

    def __repr__(self) -> str:
        return f"<PathBoolean operation={self.operation!r}>"

    __str__ = __repr__


def _affine_scale(sx: float, sy: float, origin: tuple[float, float]) -> tuple[float, float, float, float, float, float]:
    ox, oy = float(origin[0]), float(origin[1])
    return (float(sx), 0.0, 0.0, float(sy), ox - ox * float(sx), oy - oy * float(sy))


def _affine_rotate(degrees: float, origin: tuple[float, float]) -> tuple[float, float, float, float, float, float]:
    rad = math.radians(float(degrees))
    c, s = math.cos(rad), math.sin(rad)
    ox, oy = float(origin[0]), float(origin[1])
    return (c, s, -s, c, ox - (c * ox - s * oy), oy - (s * ox + c * oy))


class Path(_ShapeProxy):
    """Path (contour) in a `Drawing`."""

    @property
    def closed(self) -> bool:
        """Whether the contour is closed (`True`) or open (`False`)."""
        return bool(self._data().get("closed", True))

    @closed.setter
    def closed(self, value: bool) -> None:
        self._font._backend.set_path_closed(
            self._glyph_name, self._drawing_id, self._shape_index, bool(value)
        )

    def reverse(self) -> None:
        """Reverse the contour direction of this path."""
        self._font._backend.reverse_path(self._glyph_name, self._drawing_id, self._shape_index)

    def setStartNode(self, index: int) -> None:
        """Rotate this closed path so the on-curve node at `index` becomes index 0."""
        self._font._backend.set_path_start_node(
            self._glyph_name, self._drawing_id, self._shape_index, int(index)
        )

    def transform(self, affine: Sequence[float]) -> None:
        """Apply a 2D affine matrix `[xx, xy, yx, yy, dx, dy]` to all nodes of this path (`x' = xx*x + yx*y + dx`, `y' = xy*x + yy*y + dy`)."""
        if len(affine) != 6:
            raise ValueError("affine must be a 6-element sequence [xx, xy, yx, yy, dx, dy]")
        self._font._backend.transform_path(
            self._glyph_name,
            self._drawing_id,
            self._shape_index,
            (
                float(affine[0]),
                float(affine[1]),
                float(affine[2]),
                float(affine[3]),
                float(affine[4]),
                float(affine[5]),
            ),
        )

    def translate(self, dx: float, dy: float) -> None:
        """Translate all nodes of this path by `(dx, dy)`."""
        self.transform((1.0, 0.0, 0.0, 1.0, float(dx), float(dy)))

    def scale(
        self, sx: float, sy: float | None = None, *, origin: tuple[float, float] = (0.0, 0.0)
    ) -> None:
        """Scale this path about `origin`."""
        self.transform(_affine_scale(sx, sx if sy is None else sy, origin))

    def rotate(self, degrees: float, *, origin: tuple[float, float] = (0.0, 0.0)) -> None:
        """Rotate this path counter-clockwise by `degrees` about `origin`."""
        self.transform(_affine_rotate(degrees, origin))

    def flip(
        self,
        *,
        horizontal: bool = True,
        vertical: bool = False,
        origin: tuple[float, float] = (0.0, 0.0),
    ) -> None:
        """Mirror this path horizontally and/or vertically about `origin`."""
        self.transform(
            _affine_scale(-1.0 if horizontal else 1.0, -1.0 if vertical else 1.0, origin)
        )

    def parent(self) -> Shape:
        """Return the wrapping `Shape`."""
        return Shape(self._font, self._glyph_name, self._drawing_id, self._shape_index)

    @property
    def boolean(self) -> PathBoolean:
        """Non-destructive FIP001 boolean settings for this path."""
        return PathBoolean(self)

    @boolean.setter
    def boolean(self, value: str | dict[str, Any] | None) -> None:
        if value is None:
            self.boolean.clear()
        elif isinstance(value, str):
            self.boolean.operation = value
        elif isinstance(value, dict):
            if "operation" in value:
                self.boolean.operation = value["operation"]
            elif "isSubtraction" in value:
                self.boolean.isSubtraction = bool(value["isSubtraction"])
            else:
                raise ValueError(f"Invalid path.boolean dict: {value!r}")
        else:
            raise TypeError(f"Invalid path.boolean value: {value!r}")

    @property
    def stroke(self) -> PathStroke:
        """Live Glyphs 3 stroke settings for this path."""
        return PathStroke(self)

    @stroke.setter
    def stroke(self, value: dict[str, Any] | None) -> None:
        if value is None:
            self.stroke.clear()
        elif isinstance(value, dict):
            self.stroke.set(value)
        else:
            raise TypeError(f"Invalid path.stroke value: {value!r}")

    @property
    def nodes(self) -> _DeletableSequence[Node]:
        """Nodes belonging to this path."""
        return _DeletableSequence(
            lambda: [
                Node(self._font, self._glyph_name, self._drawing_id, self._shape_index, i)
                for i in range(len(self._data().get("nodes") or []))
            ],
            self.removeNode,
        )

    def __len__(self) -> int:
        return len(self._data().get("nodes") or [])

    def __iter__(self) -> Iterator[Node]:
        return iter(self.nodes)

    def __getitem__(self, index: int | slice) -> Any:
        return self.nodes[index]

    def __contains__(self, value: object) -> bool:
        return value in self.nodes

    def insertNode(self, index: int, x: float, y: float, nodetype: NodeType = "Line", smooth: bool = False) -> Node:
        """Insert a node at `index`. For cubic curves, place two `'OffCurve'` nodes before the target `'Curve'` node."""
        self._font._backend.insert_node(
            self._glyph_name, self._drawing_id, self._shape_index,
            int(index), float(x), float(y), nodetype, bool(smooth),
        )
        return Node(self._font, self._glyph_name, self._drawing_id, self._shape_index, int(index))

    def appendNode(self, x: float, y: float, nodetype: NodeType = "Line", smooth: bool = False) -> Node:
        """Append a node to the end of the path.

        Example:
            ```python
            p = drawing.addPath(closed=True)
            p.appendNode(0, 0, "Line")
            p.appendNode(50, 0, "OffCurve")
            p.appendNode(100, 50, "OffCurve")
            p.appendNode(100, 100, "Curve", smooth=True)
            ```
        """
        idx = len(self)
        return self.insertNode(idx, x, y, nodetype, smooth)

    def removeNode(self, index: int) -> None:
        """Remove a node at the specified index."""
        self._font._backend.remove_node(
            self._glyph_name, self._drawing_id, self._shape_index, int(index)
        )

    def __repr__(self) -> str:
        d = self._data()
        return f"<Path {'closed' if d.get('closed', True) else 'open'} {len(d.get('nodes') or [])} nodes>"


class Component(_ShapeProxy):
    """Component referencing another glyph inside a `Drawing`."""

    def parent(self) -> Shape:
        """Return the wrapping `Shape`."""
        return Shape(self._font, self._glyph_name, self._drawing_id, self._shape_index)

    @property
    def reference(self) -> str:
        """Name of the referenced glyph."""
        return str(self._data()["reference"])

    @reference.setter
    def reference(self, value: str) -> None:
        self._font._backend.set_component_reference(
            self._glyph_name, self._drawing_id, self._shape_index, str(value)
        )

    @property
    def transform(self) -> ComponentTransform:
        """Live decomposed affine transform (`translation`, `scale`, `rotation`, `skew`)."""
        return ComponentTransform(self._font, self._glyph_name, self._drawing_id, self._shape_index)

    @property
    def automaticAlignment(self) -> bool:
        """Whether this component participates in automatic composite alignment."""
        return bool(
            self._font._backend.get_component_automatic_alignment(
                self._glyph_name, self._drawing_id, self._shape_index
            )
        )

    @automaticAlignment.setter
    def automaticAlignment(self, value: bool) -> None:
        self._font._backend.set_component_automatic_alignment(
            self._glyph_name, self._drawing_id, self._shape_index, bool(value)
        )

    @property
    def anchor(self) -> str | None:
        """Optional target anchor override for automatic component attachment."""
        return (self._data().get("format_specific") or {}).get(
            "com.schriftgestalt.Glyphs.componentAnchor"
        )

    @anchor.setter
    def anchor(self, value: str | None) -> None:
        self._font._backend.set_component_anchor(
            self._glyph_name,
            self._drawing_id,
            self._shape_index,
            None if value is None else str(value),
        )

    def decompose(self) -> int | None:
        """Replace this component with transformed copies of its referenced paths."""
        return self._font._backend.decompose_component(
            self._glyph_name, self._drawing_id, self._shape_index
        )

    def __repr__(self) -> str:
        t = self.transform
        parts = [f'"{self.reference}"']
        tr, sc, sk = t.translation, t.scale, t.skew
        translate = f"({_format_repr_number(tr[0])}, {_format_repr_number(tr[1])})"
        if translate != "(0, 0)":
            parts.append(f"translate={translate}")
        rotate = _format_repr_degrees(t.rotation)
        if rotate != "0°":
            parts.append(f"rotate={rotate}")
        scale = f"({_format_repr_number(sc[0])}, {_format_repr_number(sc[1])})"
        if scale != "(1, 1)":
            parts.append(f"scale={scale}")
        skew = f"({_format_repr_degrees(sk[0])}, {_format_repr_degrees(sk[1])})"
        if skew != "(0°, 0°)":
            parts.append(f"skew={skew}")
        return f"<Component {' '.join(parts)}>"


class Shape(_ShapeProxy):
    """Shape wrapper that contains either a `Path` or a `Component`."""

    def parent(self) -> Drawing:
        """Return the owning `Drawing`."""
        return Drawing(self._font, self._glyph_name, self._drawing_id)

    def isPath(self) -> bool:
        """Check whether this shape is a `Path`."""
        return "nodes" in self._data()

    def isComponent(self) -> bool:
        """Check whether this shape is a `Component`."""
        return "reference" in self._data()

    def asPath(self) -> Path:
        """Return this shape as a `Path` (raises `TypeError` if not a path)."""
        if not self.isPath():
            raise TypeError("Shape is not a Path")
        return Path(self._font, self._glyph_name, self._drawing_id, self._shape_index)

    def asComponent(self) -> Component:
        """Return this shape as a `Component` (raises `TypeError` if not a component)."""
        if not self.isComponent():
            raise TypeError("Shape is not a Component")
        return Component(self._font, self._glyph_name, self._drawing_id, self._shape_index)

    def __repr__(self) -> str:
        if self.isComponent():
            return f"<Shape:{self.asComponent()!r}>"
        if self.isPath():
            return f"<Shape:{self.asPath()!r}>"
        return "<Shape>"


class Anchor(_HeldChild):
    """Anchor point in a `Drawing`."""

    def __init__(self, font: Font, glyph_name: str, drawing_id: str, anchor_index: int) -> None:
        self._font = font
        self._glyph_name = glyph_name
        self._drawing_id = drawing_id
        self._anchor_index = anchor_index

    def _held_path(self) -> tuple[str | None, list[str | int]]:
        return self._drawing_id, ["anchors", self._anchor_index]

    def _hold_places(self, places: list[int]) -> None:
        [self._anchor_index] = places

    def _data(self) -> dict[str, Any]:
        return self._font._drawing_json(self._glyph_name, self._drawing_id)["anchors"][self._anchor_index]

    def _update(self, x: float | None = None, y: float | None = None, name: str | None = None) -> None:
        self._font._backend.update_anchor(
            self._glyph_name, self._drawing_id, self._anchor_index, x, y, name
        )

    def parent(self) -> Drawing:
        """Return the owning `Drawing`."""
        return Drawing(self._font, self._glyph_name, self._drawing_id)

    @property
    def id(self) -> str | None:
        """Stable anchor identifier."""
        return self._data().get("id")

    @property
    def name(self) -> str:
        """Anchor name (e.g. `'top'`, `'_top'`)."""
        return str(self._data().get("name", ""))

    @name.setter
    def name(self, value: str) -> None:
        self._update(name=str(value))

    @property
    def x(self) -> float:
        """Horizontal coordinate in font units."""
        return float(self._data()["x"])

    @x.setter
    def x(self, value: float) -> None:
        self._update(x=float(value))

    @property
    def y(self) -> float:
        """Vertical coordinate in font units."""
        return float(self._data()["y"])

    @y.setter
    def y(self, value: float) -> None:
        self._update(y=float(value))

    def _identity_key(self) -> tuple[Any, ...]:
        return (self._font._backend.identity, self._glyph_name, self._drawing_id, self._anchor_index)

    def __repr__(self) -> str:
        d = self._data()
        name = f' "{d["name"]}"' if d.get("name") else ""
        return f"<Anchor{name} ({_format_repr_number(d['x'])}, {_format_repr_number(d['y'])})>"


class Drawing(_HeldChild):
    """A glyph’s drawing at a station, or a free drawing at a location of its own."""

    def __init__(self, font: Font, glyph_name: str, drawing_id: str) -> None:
        self._font = font
        self._glyph_name = glyph_name
        self._id = drawing_id

    def _held_path(self) -> tuple[str | None, list[str | int]]:
        return self._id, []

    def _data(self) -> dict[str, Any]:
        return self._font._drawing_json(self._glyph_name, self._id)

    def parent(self) -> Glyph:
        """Return the owning `Glyph`."""
        return Glyph(self._font, self._glyph_name)

    @property
    def id(self) -> str:
        return self._id

    @property
    def name(self) -> str | None:
        """Explicit drawing name (if set)."""
        return self._data().get("name")

    @name.setter
    def name(self, value: str | None) -> None:
        self._font._backend.set_drawing_name(
            self._glyph_name, self._id, None if value is None else str(value)
        )

    @property
    def is_background(self) -> bool:
        """Whether this drawing is a background reference drawing."""
        return bool(self._data().get("is_background", False))

    @property
    def background_drawing_id(self) -> str | None:
        """ID of the paired background drawing, if any."""
        return self._data().get("background_layer_id")

    @property
    def station(self) -> StationRef:
        """Babelfont station binding (`DefaultForMaster`, `AssociatedWithMaster`, or `FreeFloating`)."""
        return _AttrDictProxy(read_fn=lambda: self._data().get("master") or {})  # type: ignore[return-value]

    def _set_location_coord(self, tag: str, coord: float) -> None:
        cur = dict(self._data().get("location") or {})
        cur[tag] = float(coord)
        self.location = cur

    @property
    def location(self) -> dict[str, float]:
        """Designspace coordinates of this drawing (for free drawings, e.g. `{"wght": 550.0}`)."""
        return _AttrDictProxy(  # type: ignore[return-value]
            read_fn=lambda: self._data().get("location") or {},
            write_fn=self._set_location_coord,
        )

    @location.setter
    def location(self, value: dict[str, float]) -> None:
        self._font._backend.set_drawing_location(
            self._glyph_name, self._id, [(str(k), float(val)) for k, val in value.items()]
        )

    @property
    def width(self) -> float:
        """Advance width in font units."""
        return float(self._data()["width"])

    @width.setter
    def width(self, value: float) -> None:
        self._font._backend.set_drawing_width(self._glyph_name, self._id, float(value))

    @property
    def lsb(self) -> float:
        """Left sidebearing in font units."""
        return float(self._font._backend.drawing_lsb(self._glyph_name, self._id))

    @lsb.setter
    def lsb(self, value: float) -> None:
        self._font._backend.set_drawing_lsb(self._glyph_name, self._id, float(value))

    @property
    def rsb(self) -> float:
        """Right sidebearing in font units."""
        return float(self._font._backend.drawing_rsb(self._glyph_name, self._id))

    @rsb.setter
    def rsb(self, value: float) -> None:
        self._font._backend.set_drawing_rsb(self._glyph_name, self._id, float(value))

    @property
    def leftMetricsKey(self) -> str | None:
        """Drawing-level left sidebearing metrics key (e.g. `'==H'`, `'==+10'`)."""
        return (self._data().get("format_specific") or {}).get(
            "com.schriftgestalt.Glyphs.metricLeft"
        )

    @leftMetricsKey.setter
    def leftMetricsKey(self, value: str | None) -> None:
        self._font._backend.set_drawing_metrics_key(
            self._glyph_name, self._id, True, None if value is None else str(value)
        )

    @property
    def rightMetricsKey(self) -> str | None:
        """Drawing-level right sidebearing metrics key (e.g. `'==H'`, `'==-10'`)."""
        return (self._data().get("format_specific") or {}).get(
            "com.schriftgestalt.Glyphs.metricRight"
        )

    @rightMetricsKey.setter
    def rightMetricsKey(self, value: str | None) -> None:
        self._font._backend.set_drawing_metrics_key(
            self._glyph_name, self._id, False, None if value is None else str(value)
        )

    def resolveMetricsKey(self, side: MetricsSide = "left") -> float | None:
        """Resolve the effective metrics key (`=H`, `==+10`, etc.) for this drawing on `side`."""
        return self._font._backend.resolve_drawing_metrics_key(
            self._glyph_name, self._id, side == "left"
        )

    def getSidebearingsAtHeight(self, y: float) -> tuple[float, float] | None:
        """Measure `(lsb, rsb)` of this drawing along the horizontal line at height `y`."""
        return self._font._backend.drawing_sidebearings_at_height(
            self._glyph_name, self._id, float(y)
        )

    def getIntersectionsOnLine(
        self, x1: float, y1: float, x2: float, y2: float
    ) -> list[tuple[float, float]]:
        """Return all `(x, y)` contour intersections along the segment `(x1, y1)` → `(x2, y2)`."""
        return self._font._backend.drawing_intersections_on_line(
            self._glyph_name, self._id, float(x1), float(y1), float(x2), float(y2)
        )

    def transform(self, affine: Sequence[float]) -> None:
        """Apply a 2D affine matrix `[xx, xy, yx, yy, dx, dy]` to all shapes and anchors of this drawing (`x' = xx*x + yx*y + dx`, `y' = xy*x + yy*y + dy`)."""
        if len(affine) != 6:
            raise ValueError("affine must be a 6-element sequence [xx, xy, yx, yy, dx, dy]")
        self._font._backend.transform_drawing(
            self._glyph_name,
            self._id,
            (
                float(affine[0]),
                float(affine[1]),
                float(affine[2]),
                float(affine[3]),
                float(affine[4]),
                float(affine[5]),
            ),
        )

    def translate(self, dx: float, dy: float) -> None:
        """Translate all shapes and anchors of this drawing by `(dx, dy)`."""
        self.transform((1.0, 0.0, 0.0, 1.0, float(dx), float(dy)))

    def scale(
        self, sx: float, sy: float | None = None, *, origin: tuple[float, float] = (0.0, 0.0)
    ) -> None:
        """Scale all shapes and anchors of this drawing about `origin`."""
        self.transform(_affine_scale(sx, sx if sy is None else sy, origin))

    def rotate(self, degrees: float, *, origin: tuple[float, float] = (0.0, 0.0)) -> None:
        """Rotate all shapes and anchors of this drawing counter-clockwise by `degrees` about `origin`."""
        self.transform(_affine_rotate(degrees, origin))

    def flip(
        self,
        *,
        horizontal: bool = True,
        vertical: bool = False,
        origin: tuple[float, float] = (0.0, 0.0),
    ) -> None:
        """Mirror all shapes and anchors of this drawing horizontally and/or vertically about `origin`."""
        self.transform(
            _affine_scale(-1.0 if horizontal else 1.0, -1.0 if vertical else 1.0, origin)
        )

    def booleanOp(
        self,
        op: BooleanOperation,
        shape_indices: Iterable[int] | None = None,
    ) -> int:
        """Run a destructive boolean operation on this drawing’s paths (all paths when `shape_indices` is `None`) and return the resulting path count."""
        idxs = None if shape_indices is None else [int(i) for i in shape_indices]
        return self._font._backend.apply_drawing_boolean(self._glyph_name, self._id, str(op), idxs)

    def removeOverlaps(self, shape_indices: Iterable[int] | None = None) -> int:
        """Remove path overlaps on this drawing via boolean union."""
        return self.booleanOp("union", shape_indices=shape_indices)

    def reinterpolate(self) -> None:
        """Reinterpolate this drawing from the glyph’s sibling station drawings."""
        self._font._backend.reinterpolate_drawing(self._glyph_name, self._id)

    def getBoundingBox(self, include_anchors: bool = False) -> BoundingBox | None:
        """Return the canonical bounding box dict or `None` for an empty drawing."""
        bounds = self._font._backend.drawing_bounds(
            self._glyph_name, self._id, bool(include_anchors)
        )
        if bounds is None:
            return None
        return {
            "minX": bounds[0],
            "minY": bounds[1],
            "maxX": bounds[2],
            "maxY": bounds[3],
        }

    @property
    def shapes(self) -> _DeletableSequence[Shape]:
        """All shapes (paths and components) in this drawing."""
        return _DeletableSequence(
            lambda: [
                Shape(self._font, self._glyph_name, self._id, i)
                for i in range(len(self._data().get("shapes") or []))
            ],
            self.removeShape,
        )

    @property
    def paths(self) -> Sequence[Path]:
        """Direct `Path` objects in this drawing."""
        return _ReadOnlySequence([
            Path(self._font, self._glyph_name, self._id, i)
            for i, s in enumerate(self._data().get("shapes") or [])
            if "nodes" in s
        ])

    @property
    def components(self) -> Sequence[Component]:
        """Direct `Component` objects in this drawing."""
        return _ReadOnlySequence([
            Component(self._font, self._glyph_name, self._id, i)
            for i, s in enumerate(self._data().get("shapes") or [])
            if "reference" in s
        ])

    @property
    def anchors(self) -> _DeletableSequence[Anchor]:
        """Anchors stored directly on this drawing."""
        return _DeletableSequence(
            lambda: [
                Anchor(self._font, self._glyph_name, self._id, i)
                for i in range(len(self._data().get("anchors") or []))
            ],
            self.removeAnchor,
        )

    @property
    def guides(self) -> _DeletableSequence[Guide]:
        """Guidelines stored on this drawing."""
        return _DeletableSequence(
            lambda: [
                Guide(g, owner=self, index=i)
                for i, g in enumerate(self._data().get("guides") or [])
            ],
            self.removeGuide,
        )

    def findAnchor(self, anchor_name: str) -> Anchor | None:
        """Find a stored anchor on this drawing by name."""
        for anchor in self.anchors:
            if anchor.name == anchor_name:
                return anchor
        return None

    def findGuide(self, guide_name: str) -> Guide | None:
        """Find a guide on this drawing by name."""
        for guide in self.guides:
            if guide.name == guide_name:
                return guide
        return None

    def addGuide(
        self,
        pos: GuidePosition,
        name: str | None = None,
        color: GuideColor | None = None,
    ) -> Guide:
        """Add a new guide to this drawing.

        Example:
            ```python
            drawing.addGuide({"x": 100, "y": 0, "angle": 90}, name="left-stem")
            ```
        """
        _ = color
        x = float(pos.get("x", 0.0))
        y = float(pos.get("y", 0.0))
        angle = float(pos.get("angle", 0.0))
        self._font._backend.add_drawing_guide(self._glyph_name, self._id, x, y, angle, name)
        guides = self._data().get("guides") or []
        return Guide(guides[-1], owner=self, index=len(guides) - 1)

    def removeGuide(self, index: int) -> None:
        """Remove a guide at the specified index."""
        self._font._backend.remove_drawing_guide(self._glyph_name, self._id, int(index))

    def isAutomaticAlignedDrawing(self) -> bool:
        """Return whether this drawing is automatically composed and aligned."""
        return bool(self._font._backend.is_automatic_aligned_drawing(self._glyph_name, self._id))

    def addPath(self, closed: bool = True) -> Path:
        """Add a new path to the drawing."""
        self._font._backend.add_path(self._glyph_name, self._id, bool(closed))
        return Path(self._font, self._glyph_name, self._id, len(self._data().get("shapes") or []) - 1)

    def expandStrokes(self, removeOverlaps: bool = False) -> None:
        """Expand all stroked paths in this drawing into closed contours."""
        self._font._backend.expand_drawing_strokes(self._glyph_name, self._id, bool(removeOverlaps))

    def addComponent(self, reference: str, *, automatic: bool = False) -> Component:
        """Add a new component referencing `reference` to this drawing."""
        self._font._backend.add_component(self._glyph_name, self._id, str(reference), bool(automatic))
        return Component(self._font, self._glyph_name, self._id, len(self._data().get("shapes") or []) - 1)

    def removeShape(self, index: int) -> None:
        """Remove a shape at the specified index."""
        self._font._backend.remove_shape(self._glyph_name, self._id, int(index))

    def addAnchor(self, x: float, y: float, name: str = "") -> Anchor:
        """Add a new anchor to the drawing."""
        self._font._backend.add_anchor(self._glyph_name, self._id, float(x), float(y), str(name))
        return Anchor(self._font, self._glyph_name, self._id, len(self._data().get("anchors") or []) - 1)

    def removeAnchor(self, index: int) -> None:
        """Remove an anchor at the specified index."""
        self._font._backend.remove_anchor(self._glyph_name, self._id, int(index))

    def toJSON(self) -> DrawingJSON:
        """Return the resting Babelfont JSON dict for this drawing."""
        return self._data()

    def toCompileJSON(self) -> DrawingJSON:
        """Return the compile-facing Babelfont JSON dict for this drawing."""
        return self._font._backend.to_compile_drawing_json(self._glyph_name, self._id)

    def getStationId(self) -> str | None:
        """Return the station ID linked to this drawing, if any."""
        master = self._data().get("master") or {}
        mid = master.get("master") if isinstance(master, dict) else None
        return mid if isinstance(mid, str) and mid else None

    def getStation(self) -> Station | None:
        """Return the resolved `Station` object for this drawing, if any."""
        sid = self.getStationId()
        return self._font.findStation(sid) if sid else None

    def getComputedName(self) -> str:
        """Return the explicit drawing name, or a computed name from its station/location."""
        explicit = self.name
        if explicit:
            return str(explicit)
        station = self.getStation()
        if station is not None:
            return _format_repr_name(station.name)
        loc = _format_repr_location(self._data().get("location"))
        return loc or self._id

    def _identity_key(self) -> tuple[Any, ...]:
        return (self._font._backend.identity, self._glyph_name, self._id)

    def __repr__(self) -> str:
        d = self._data()
        return f'<Drawing width={_format_repr_number(d.get("width", 0))} station="{self.getStationId() or "none"}" shapes={len(d.get("shapes") or [])}>'


class FeatureVariationGlyph(_ModelBase):
    """An authorable view over one conditional Glyphs feature-variation drawing family."""

    def __init__(self, glyph: Glyph, family_id: str) -> None:
        self._glyph = glyph
        self._id = family_id

    @property
    def id(self) -> str:
        return self._id

    def _get_backend(self) -> ModelBackend:
        return self._glyph._font._backend

    def parent(self) -> Glyph:
        """Return the owning `Glyph`."""
        return self._glyph

    def setAxisRules(self, axis_rules: list[AxisRule]) -> FeatureVariationGlyph:
        """Replace the shared feature-variation axis rules on every drawing in this family.

        Example:
            ```python
            fv.setAxisRules([{"min": 600.0, "max": 900.0}])
            ```
        """
        new_id = self._glyph._font._backend.set_feature_variation_axis_rules(
            self._glyph.name, self.id, axis_rules
        )
        return FeatureVariationGlyph(self._glyph, new_id)

    @property
    def name(self) -> str:
        return self._glyph.name

    @property
    def drawings(self) -> list[Drawing]:
        return [e["drawing"] for e in self._glyph.getFeatureVariationDrawingEntries(self.id)]

    def findDrawingById(self, drawing_id: str) -> Drawing | None:
        """Find a drawing in this variation family by ID."""
        for drawing in self.drawings:
            if drawing.id == drawing_id:
                return drawing
        return None

    def findDrawingByStationId(self, station_id: str) -> Drawing | None:
        """Find a drawing in this variation family by station ID."""
        for drawing in self.drawings:
            if drawing.getStationId() == station_id:
                return drawing
        return None

    def findDrawingByName(self, name: str) -> Drawing | None:
        """Find a drawing in this variation family by explicit or computed name."""
        drawings = self.drawings
        for drawing in drawings:
            if drawing.name == name:
                return drawing
        for drawing in drawings:
            if drawing.getComputedName() == name:
                return drawing
        return None

    def _identity_key(self) -> tuple[Any, ...]:
        return (self._glyph._font._backend.identity, self._glyph.name, self.id)

    def __repr__(self) -> str:
        return f'<FeatureVariationGlyph "{self.name}" {len(self.drawings)} drawings>'


class Glyph(_HeldChild):
    """A glyph in a `Font`."""

    def __init__(self, font: Font, name: str) -> None:
        self._font = font
        self._glyph_name = name

    def _data(self) -> dict[str, Any]:
        g = self._font._glyph_json(self._glyph_name)
        if g is None:
            raise KeyError(f"Glyph '{self._glyph_name}' not found")
        return g

    def parent(self) -> Font:
        """Return the parent `Font`."""
        return self._font

    @property
    def name(self) -> str:
        """Unique glyph name."""
        return self._glyph_name

    @property
    def category(self) -> GlyphCategory | str:
        """Glyph category (`'Base'`, `'Mark'`, `'Ligature'`, `'Unknown'`, or custom string)."""
        return self._data().get("category", "Base")

    @category.setter
    def category(self, value: GlyphCategory | str) -> None:
        self._font._backend.set_glyph_metadata(self._glyph_name, category=str(value))

    @property
    def exported(self) -> bool:
        """Whether this glyph is included in compiled binary fonts."""
        return bool(self._data().get("exported", True))

    @exported.setter
    def exported(self, value: bool) -> None:
        self._font._backend.set_glyph_metadata(self._glyph_name, exported=bool(value))

    @property
    def production_name(self) -> str | None:
        """Optional production glyph name used on binary export."""
        return self._data().get("production_name")

    @production_name.setter
    def production_name(self, value: str | None) -> None:
        self._font._backend.set_glyph_metadata(
            self._glyph_name, production_name=None if value is None else str(value)
        )

    @property
    def leftMetricsKey(self) -> str | None:
        """Glyph-level left sidebearing metrics key (e.g. `'=H'`, `'=a+10'`)."""
        return (self._data().get("format_specific") or {}).get("metric_left")

    @leftMetricsKey.setter
    def leftMetricsKey(self, value: str | None) -> None:
        self._font._backend.set_glyph_metrics_key(
            self._glyph_name, True, None if value is None else str(value)
        )

    @property
    def rightMetricsKey(self) -> str | None:
        """Glyph-level right sidebearing metrics key (e.g. `'=H'`, `'=a-10'`)."""
        return (self._data().get("format_specific") or {}).get("metric_right")

    @rightMetricsKey.setter
    def rightMetricsKey(self, value: str | None) -> None:
        self._font._backend.set_glyph_metrics_key(
            self._glyph_name, False, None if value is None else str(value)
        )

    @property
    def isCompatible(self) -> bool:
        """Whether this glyph’s main drawings are outline-compatible across stations."""
        res = self.calculateOutlineCompatibility()
        return bool(res.get("compatible", True))

    @property
    def glyphData(self) -> GlyphDataRecord | None:
        """Unicode and naming metadata for this glyph (lazy-loaded from bundled glyph data)."""
        try:
            return self._font._backend.ext_getattr(self, "glyphData")
        except AttributeError:
            pass
        from counterpunch._glyph_data import resolve_glyph_data

        return resolve_glyph_data(self._font, self._glyph_name, list(self.codepoints))

    @property
    def qa(self) -> list[QaMessage]:
        """Read-only quality-assurance messages for this glyph."""
        try:
            return list(self._font._backend.ext_getattr(self, "qa"))
        except AttributeError:
            pass
        messages: list[QaMessage] = []
        if not self.isCompatible:
            messages.append(
                {
                    "sourceId": "auto-qa",
                    "severity": "warning",
                    "checkId": "incompatible_outlines",
                    "messageId": f"{self._glyph_name}:incompatible_outlines",
                    "message": "Outlines are incompatible across stations",
                }
            )
        if self._glyph_name in self._font.wrongContourDirectionGlyphs():
            messages.append(
                {
                    "sourceId": "auto-qa",
                    "severity": "warning",
                    "checkId": "wrong_contour_direction",
                    "messageId": f"{self._glyph_name}:wrong_contour_direction",
                    "message": "Contour winding direction is reversed",
                }
            )
        return messages

    @property
    def hasQaIssues(self) -> bool:
        """Whether QA checks report any issues for this glyph."""
        try:
            return bool(self._font._backend.ext_getattr(self, "hasQaIssues"))
        except AttributeError:
            return len(self.qa) > 0

    def interpolate(self, location: dict[str, float]) -> DrawingJSON:
        """Interpolate this glyph at a designspace `location` and return the resulting drawing JSON.

        Example:
            ```python
            mid = glyph.interpolate({"wght": 550.0})
            ```
        """
        return self._font._backend.interpolate_glyph_drawing(
            self._glyph_name, [(str(k), float(v)) for k, v in location.items()]
        )

    @property
    def codepoints(self) -> _CodepointsProxy:
        """Live list of Unicode codepoints assigned to this glyph."""
        return _CodepointsProxy(
            read_fn=lambda: list(self._data().get("codepoints") or []),
            write_fn=lambda cps: self._font._backend.set_glyph_codepoints(self._glyph_name, cps),
        )

    @property
    def drawings(self) -> Sequence[Drawing]:
        """Foreground drawings of this glyph."""
        return _ReadOnlySequence([
            Drawing(self._font, self._glyph_name, str(d["id"]))
            for d in (self._data().get("layers") or [])
            if d.get("id") and not d.get("is_background")
        ])

    @property
    def anchors(self) -> Sequence[Anchor]:
        """All anchors across all drawings of this glyph."""
        return _ReadOnlySequence([a for drawing in self.drawings for a in drawing.anchors])

    @property
    def featureVariations(self) -> Sequence[FeatureVariationGlyph]:
        """Synthetic authorable views over this glyph’s feature-variation drawing families."""
        seen: list[str] = []
        for entry in self.getFeatureVariationDrawingEntries():
            fid = entry["familyId"]
            if fid not in seen:
                seen.append(fid)
        return _ReadOnlySequence([FeatureVariationGlyph(self, fid) for fid in seen])

    def findFeatureVariation(self, name: str) -> FeatureVariationGlyph | None:
        """Find a feature-variation family on this glyph by name or family ID."""
        for fv in self.featureVariations:
            if fv.id == name or fv.name == name:
                return fv
        return None

    def findDrawingById(self, drawing_id: str) -> Drawing | None:
        """Find a drawing on this glyph by ID."""
        for d in self._data().get("layers") or []:
            if d.get("id") == drawing_id:
                return Drawing(self._font, self._glyph_name, drawing_id)
        return None

    def findDrawingByStationId(self, station_id: str) -> Drawing | None:
        """Find a foreground drawing on this glyph by station ID."""
        layers = [d for d in (self._data().get("layers") or []) if not d.get("is_background")]
        for d in layers:
            m = d.get("master") or {}
            if m.get("type") == "DefaultForMaster" and m.get("master") == station_id:
                return Drawing(self._font, self._glyph_name, str(d["id"]))
        for d in layers:
            if (d.get("master") or {}).get("master") == station_id:
                return Drawing(self._font, self._glyph_name, str(d["id"]))
        return None

    def findDrawingByName(self, name: str) -> Drawing | None:
        """Find a foreground drawing on this glyph by explicit or computed name."""
        drawings = list(self.drawings)
        for drawing in drawings:
            if drawing.name == name:
                return drawing
        for drawing in drawings:
            if drawing.getComputedName() == name:
                return drawing
        return None

    def addDrawing(
        self,
        width: float,
        station: StationRef | None = None,
        requestedDrawingId: str | None = None,
    ) -> Drawing:
        """Add a new drawing to the glyph.

        Example:
            ```python
            free = glyph.addDrawing(500, {"type": "FreeFloating"})
            free.location = {"wght": 550}
            ```
        """
        st = station or {"type": "FreeFloating"}
        did = self._font._backend.add_drawing(
            self._glyph_name, float(width), str(st.get("type", "FreeFloating")), st.get("master"), requestedDrawingId
        )
        return Drawing(self._font, self._glyph_name, did)

    def addBackgroundDrawing(self, foreground: Drawing) -> Drawing:
        """Add a paired background drawing for `foreground`."""
        did = self._font._backend.add_background_drawing(self._glyph_name, foreground.id)
        return Drawing(self._font, self._glyph_name, did)

    def removeDrawingById(self, drawing_id: str) -> None:
        """Remove a drawing by its ID."""
        self._font._backend.remove_drawing_by_id(self._glyph_name, drawing_id)

    def calculateOutlineCompatibility(self) -> OutlineCompatibilityReport:
        """Compare outline structure compatibility across main drawings of this glyph."""
        return self._font._backend.calculate_outline_compatibility(self._glyph_name)

    def addFeatureVariation(self, axis_rules: list[AxisRule]) -> FeatureVariationGlyph:
        """Create a feature-variation drawing family for this glyph.

        Example:
            ```python
            fv = glyph.addFeatureVariation([{"min": 600.0}])
            ```
        """
        fid = self._font._backend.add_feature_variation(self._glyph_name, axis_rules)
        return FeatureVariationGlyph(self, fid)

    def removeFeatureVariation(self, fv: FeatureVariationGlyph | str) -> None:
        """Delete every drawing belonging to a feature-variation family."""
        self._font._backend.remove_feature_variation(self._glyph_name, fv if isinstance(fv, str) else fv.id)

    def getFeatureVariationDrawingEntries(
        self, family_id: str | None = None
    ) -> list[FeatureVariationDrawingEntry]:
        """List raw feature-variation drawing entries on this glyph."""
        entries = []
        for d in self._data().get("layers") or []:
            if d.get("is_background"):
                continue
            attrs = (d.get("format_specific") or {}).get("com.schriftgestalt.Glyphs.attr")
            if isinstance(attrs, dict) and isinstance(attrs.get("axisRules"), list):
                fid = json.dumps(attrs["axisRules"], separators=(",", ":"))
                if family_id is None or fid == family_id:
                    entries.append({"familyId": fid, "drawing": Drawing(self._font, self._glyph_name, str(d["id"]))})
        return entries

    def _identity_key(self) -> tuple[Any, ...]:
        return (self._font._backend.identity, self._glyph_name)

    def __repr__(self) -> str:
        cps = self.codepoints
        cp_text = ", ".join(f"U+{cp:04X}" for cp in cps) if cps else "none"
        return f'<Glyph "{self.name}" [{cp_text}] {len(self.drawings)} drawings>'


class _GlyphCollection(Sequence[Glyph]):
    """Live glyph collection supporting indexing by position or glyph name (`font.glyphs["a"]`)."""

    def __init__(self, font: Font) -> None:
        self._font = font

    def _order(self) -> list[str]:
        return list(self._font._summary()["glyph_order"])

    def __len__(self) -> int:
        return len(self._order())

    def __getitem__(self, index: int | str | slice) -> Any:
        if isinstance(index, str):
            g = self._font.findGlyph(index)
            if g is None:
                raise KeyError(index)
            return g
        order = self._order()
        return [Glyph(self._font, n) for n in order[index]] if isinstance(index, slice) else Glyph(self._font, order[index])

    def __iter__(self) -> Iterator[Glyph]:
        for name in self._order():
            yield Glyph(self._font, name)

    def __contains__(self, item: object) -> bool:
        if isinstance(item, str):
            return item in self._order()
        if isinstance(item, Glyph):
            return item._font._backend.identity == self._font._backend.identity and item._glyph_name in self._order()
        return False

    def get(self, name: str, default: Any = None) -> Any:
        g = self._font.findGlyph(str(name))
        return g if g is not None else default

    def __repr__(self) -> str:
        return repr(list(self))

    __str__ = __repr__


class Font(_ModelBase):
    """Counterpunch Font object model, unified across standalone `counterpunch-py` and in-browser Pyodide."""

    def __init__(
        self,
        _handle_or_backend: int | ModelBackend,
        *,
        _cloud_context: dict[str, Any] | None = None,
    ) -> None:
        if isinstance(_handle_or_backend, int):
            from counterpunch._backend_pyo3 import PyO3Backend

            backend: ModelBackend = PyO3Backend(_handle_or_backend)
        else:
            backend = _handle_or_backend
        self._backend: ModelBackend = backend
        self._cloud_context = _cloud_context

    def _get_backend(self) -> ModelBackend:
        return self._backend

    @property
    def _handle(self) -> int:
        handle = getattr(self._backend, "handle", None)
        if handle is None:
            raise RuntimeError("This Font is not backed by a native PyO3 handle")
        return int(handle)

    @property
    def _summary_cache(self) -> dict[str, Any] | None:
        return getattr(self._backend, "_summary_cache", None)

    @property
    def _glyph_cache(self) -> Any:
        return getattr(self._backend, "_glyph_cache", None)

    @classmethod
    def new(
        cls,
        family_name: str | None = None,
        *,
        upm: int = 1000,
        automatics: bool = True,
    ) -> Font:
        """Create a blank `Font` matching GUI File → New (1000 UPM, Regular station, `.notdef`, `space`)."""
        from counterpunch import _core

        return cls(_core.create_new_font(family_name, int(upm), bool(automatics)))

    @classmethod
    def open(cls, path: str | FsPath, *, automatics: bool, read_only: bool = False) -> Font:
        """Open a local font source (`.babelfont`, `.glyphs`, `.glyphspackage`, `.ufo`, `.designspace`, `.vfj`, `.ttf`/`.otf`)."""
        if not isinstance(automatics, bool):
            raise TypeError("automatics must be a bool (True or False)")
        from counterpunch import _core

        return cls(_core.open_path(str(path), automatics, bool(read_only)))

    @classmethod
    def fromJSONString(cls, json_str: str, *, automatics: bool = True, read_only: bool = False) -> Font:
        """Create a `Font` instance from a Babelfont JSON string."""
        from counterpunch import _core

        return cls(_core.open_json(json_str, bool(automatics), bool(read_only)))

    from_json_string = fromJSONString

    @classmethod
    def from_cloud_snapshot(cls, documents: Iterable[tuple[str, bytes]], *, read_only: bool = False) -> Font:
        """Hydrate a `Font` from raw `(shard_id, yjs_update_bytes)` documents."""
        from counterpunch import _core

        return cls(_core.open_cloud_document_set([(str(d), bytes(r)) for d, r in documents], bool(read_only)))

    @classmethod
    def open_cloud(
        cls,
        room_id: str,
        *,
        token: str | None = None,
        api_url: str | None = None,
        read_only: bool = False,
        sync: Literal["manual", "auto"] = "manual",
        progress: ProgressCallback = True,
    ) -> Font:
        """Open a Counterpunch Cloud room by asset/room ID."""
        if sync not in ("manual", "auto"):
            raise ValueError("sync must be 'manual' or 'auto'")
        from counterpunch import _core
        from counterpunch.cloud import CloudProgressReporter, fetch_cloud_room_documents, resolve_api_token

        resolved_token = resolve_api_token(token)
        reporter = CloudProgressReporter("Loading cloud font", progress)
        session, docs = fetch_cloud_room_documents(
            room_id,
            token=resolved_token,
            api_url=api_url,
            read_only=bool(read_only),
            reporter=reporter,
        )
        total = len(docs)
        reporter.update("Hydrating font…", total, total)
        handle = _core.open_cloud_document_set(docs, bool(read_only))
        reporter.finish("Loaded", total)
        return cls(
            handle,
            _cloud_context={
                "session": session,
                "room_id": room_id,
                "token": resolved_token,
                "api_url": api_url,
                "read_only": read_only,
                "sync": sync,
            },
        )

    def save_to_cloud(
        self,
        name: str | None = None,
        *,
        token: str | None = None,
        api_url: str | None = None,
        attach: bool = True,
        progress: ProgressCallback = True,
    ) -> str:
        """Seed this font to Counterpunch Cloud as a new asset and return its asset ID."""
        from counterpunch import _core
        from counterpunch.cloud import CloudProgressReporter, resolve_api_token, seed_cloud_room

        resolved_token = resolve_api_token(token)
        resolved_name = (name or "").strip()
        if not resolved_name:
            resolved_name = _format_repr_name(self._summary().get("names", {}).get("family_name"))
            if resolved_name == "unnamed":
                resolved_name = "Untitled"
        reporter = CloudProgressReporter("Seeding cloud font", progress)
        reporter.update("Preparing shards…", 0, 0)
        raw_shards = _core.export_cloud_seed_document_set(self._handle, False)
        shards = [(str(sid), bytes(buf)) for sid, buf in raw_shards]
        session, asset_id = seed_cloud_room(
            resolved_name,
            shards,
            token=resolved_token,
            api_url=api_url,
            reporter=reporter,
        )
        if attach:
            from counterpunch._backend_pyo3 import PyO3Backend

            new_handle = _core.open_cloud_document_set(shards, False)
            old_backend = self._backend
            self._backend = PyO3Backend(new_handle)
            old_backend.close()
            self._cloud_context = {
                "session": session,
                "room_id": asset_id,
                "token": resolved_token,
                "api_url": api_url,
                "read_only": False,
                "sync": "manual",
            }
        reporter.finish("Seeded", len(shards))
        return asset_id

    def _fetch_session_updates(self, session: Any, shard_ids: list[str]) -> list[tuple[str, bytes]]:
        return (
            list(session.fetch_shard_updates(shard_ids))
            if hasattr(session, "fetch_shard_updates")
            else list(session.fetch_pack_shards(shard_ids).items())
        )

    def cloud_shard_ids(self) -> list[str]:
        """Return all Y.Doc shard IDs loaded in this cloud font session."""
        from counterpunch import _core

        return list(_core.cloud_shard_ids(self._handle))

    def apply_cloud_updates(self, updates: Iterable[tuple[str, bytes]]) -> None:
        """Apply raw `(shard_id, yjs_update_bytes)` cloud updates to this font."""
        from counterpunch import _core

        _core.apply_cloud_remote_updates(self._handle, [(str(s), bytes(r)) for s, r in updates])

    def export_cloud_updates(self) -> list[tuple[str, bytes]]:
        """Export pending local edits as `(shard_id, yjs_update_bytes)` pairs."""
        from counterpunch import _core

        return [(sid, bytes(raw)) for sid, raw in _core.export_cloud_push_updates(self._handle)]

    def commit_cloud_push(self) -> None:
        """Mark all exported cloud updates as acknowledged by the room."""
        from counterpunch import _core

        _core.commit_cloud_push(self._handle)

    def _fetch_layout_shards(self, session: Any, shard_ids: list[str]) -> list[tuple[str, bytes]]:
        """Fetch Room Layout 2 shards, with empty bytes for those the room doesn’t have."""
        updates = self._fetch_session_updates(session, shard_ids)
        found = {sid for sid, _ in updates}
        return updates + [(sid, b"") for sid in shard_ids if sid not in found]

    def _follow_room_layout(self, session: Any) -> None:
        """Load the shards of a layout the room moved to since the last pull.

        Edits pushed to the old layout would be lost.
        """
        core = _require_core()
        if not core.cloud_dirty_shard_ids(self._handle):
            return
        updates = self._fetch_session_updates(session, ["font-core"])
        core_raws = [raw for sid, raw in updates if sid == "font-core" and raw]
        if not core_raws:
            return
        loaded = set(core.cloud_shard_ids(self._handle))
        layout_ids = json.loads(core.discover_cloud_core_shards(core_raws)).get("layout_shard_ids", [])
        missing = [sid for sid in dict.fromkeys(layout_ids) if sid not in loaded]
        if missing:
            updates.extend(self._fetch_layout_shards(session, missing))
            core.apply_cloud_remote_updates(self._handle, updates)

    def pull(self, shard_ids: Iterable[str] | None = None) -> list[str]:
        """Pull incremental remote updates from the connected Counterpunch Cloud room."""
        core = _require_core()

        if not self._cloud_context or "session" not in self._cloud_context:
            raise RuntimeError("Font is not connected to a live cloud session")
        session = self._cloud_context["session"]
        discover_new = shard_ids is None
        if discover_new:
            target_ids = list(core.cloud_shard_ids(self._handle))
            if "font-core" not in target_ids:
                target_ids.insert(0, "font-core")
        else:
            target_ids = list(shard_ids)
        if not target_ids:
            return []
        updates = self._fetch_session_updates(session, target_ids)
        fetched_sids: set[str] = {sid for sid, _ in updates}
        if discover_new and "font-core" in fetched_sids:
            core_raws = [raw for sid, raw in updates if sid == "font-core" and raw]
            discovered = json.loads(core.discover_cloud_core_shards(core_raws)) if core_raws else {}
            active_layout_ids = list(dict.fromkeys(discovered.get("layout_shard_ids", [])))
            active_catalog_ids = {lid for lid in active_layout_ids if lid.startswith("catalog:")}
            layout_ids = [lid for lid in active_layout_ids if lid not in fetched_sids]
            glyph_ids = list(dict.fromkeys(discovered.get("glyph_shard_ids", [])))
            if layout_ids:
                extra = self._fetch_layout_shards(session, layout_ids)
                updates.extend(extra)
                fetched_sids.update(sid for sid, _ in extra)
            catalog_docs = [
                (sid, raw)
                for sid, raw in updates
                if sid.startswith("catalog:")
                and raw
                and (not active_catalog_ids or sid in active_catalog_ids)
            ]
            if catalog_docs:
                glyph_ids = list(dict.fromkeys(glyph_ids + core.discover_cloud_catalog_glyphs(catalog_docs)))
            missing = [sid for sid in glyph_ids if sid not in fetched_sids]
            if missing:
                extra = self._fetch_session_updates(session, missing)
                updates.extend(extra)
                fetched_sids.update(sid for sid, _ in extra)
        if updates:
            core.apply_cloud_remote_updates(self._handle, updates)
        return sorted(fetched_sids)

    def push(self) -> PushResult:
        """Push dirty local shards to the connected Counterpunch Cloud room."""
        import inspect
        from counterpunch import _core

        if not self._cloud_context or "session" not in self._cloud_context:
            raise RuntimeError("Font is not connected to a live cloud session")
        if self._cloud_context.get("read_only"):
            raise PermissionError("Cannot push changes from a read-only cloud font")
        session = self._cloud_context["session"]
        accepts_glyph_meta = False
        try:
            sig = inspect.signature(session.push_shard_update)
            accepts_glyph_meta = "glyph_meta" in sig.parameters or any(
                p.kind == inspect.Parameter.VAR_KEYWORD for p in sig.parameters.values()
            )
        except (TypeError, ValueError):
            accepts_glyph_meta = False
        self._follow_room_layout(session)
        pushed: list[str] = []
        for shard_id, raw_update, glyph_meta in _core.export_cloud_push_updates_with_meta(
            self._handle
        ):
            if accepts_glyph_meta and glyph_meta is not None:
                session.push_shard_update(shard_id, bytes(raw_update), glyph_meta=glyph_meta)
            else:
                session.push_shard_update(shard_id, bytes(raw_update))
            _core.commit_cloud_push_shard(self._handle, shard_id)
            pushed.append(shard_id)
        _core.commit_cloud_push(self._handle)
        if pushed:
            remote_updates = self._fetch_session_updates(session, pushed)
            if remote_updates:
                _core.apply_cloud_remote_updates(self._handle, remote_updates)
        return {"pushed_shards": pushed}

    def copy(self, *, automatics: bool | None = None) -> Font:
        """Create an isolated O(1) copy-on-write clone of this font."""
        return Font(self._backend.copy_font(automatics))

    def apply_delta(self, source: Font) -> DirtyReport:
        """Promote edits from a `copy()` branch back onto this font atomically."""
        from counterpunch import _core

        return json.loads(_core.apply_delta(self._handle, source._handle))

    def dirty_report(self) -> DirtyReport:
        """Return a summary of glyphs and metadata modified in this session."""
        from counterpunch import _core

        return json.loads(_core.dirty_report_json(self._handle))

    def close(self) -> None:
        """Release underlying native/session resources."""
        self._backend.close()

    def __enter__(self) -> Font:
        return self

    def __exit__(self, exc_type: Any, exc: Any, tb: Any) -> None:
        self.close()

    def __del__(self) -> None:
        try:
            self.close()
        except Exception:
            pass

    def save(self, path: str | FsPath | None = None) -> SparseSavePlan | None:
        """Save the font (in-place sparse save when `path` is omitted).

        A font opened from a compiled font, `.sfd` or `.vfj` needs a `path`,
        because writing it back would lose data.
        """
        from counterpunch import _core

        raw = _core.save_font(self._handle, str(path) if path is not None else None)
        return json.loads(raw) if raw is not None else None

    def toJSONString(self) -> str:
        """Serialize the font to a Babelfont JSON string."""
        return self._backend.to_json_string()

    def expandStrokes(self, remove_overlaps: bool = True) -> None:
        """Expand all stroked paths in the font into closed contours."""
        self._backend.expand_strokes(bool(remove_overlaps))

    expand_strokes = expandStrokes

    def compile(
        self,
        *,
        subset: Iterable[str] | None = None,
        skip_features: bool = False,
        produce_varc_table: bool = False,
        feature_overlay: str | None = None,
        compile_filters: Iterable[CompileFilterSpec] | None = None,
    ) -> bytes:
        """Compile this font to binary TTF bytes via `fontc`."""
        subset_list = list(subset) if subset is not None else None
        if compile_filters:
            from counterpunch.compile_filters import run_compile_filters

            with self.copy() as filtered:
                run_compile_filters(filtered, list(compile_filters), subset=subset_list)
                return filtered._backend.compile_font(
                    subset=subset_list,
                    skip_features=bool(skip_features),
                    produce_varc_table=bool(produce_varc_table),
                    feature_overlay=feature_overlay,
                )
        return self._backend.compile_font(
            subset=subset_list,
            skip_features=bool(skip_features),
            produce_varc_table=bool(produce_varc_table),
            feature_overlay=feature_overlay,
        )

    def shape(
        self,
        text: str,
        *,
        location: dict[str, float] | None = None,
        features: Iterable[str] | None = None,
        subset: Iterable[str] | None = None,
        skip_features: bool = False,
        direction: ShapingDirection | None = None,
        script: str | None = None,
        language: str | None = None,
    ) -> list[ShapedGlyph]:
        """Compile and shape `text` using pure-Rust `harfrust`.

        `script` takes an ISO 15924 tag (e.g. `'Latn'`, `'Arab'`), `language` takes a BCP-47 tag
        (e.g. `'en'`, `'ar'`), and `features` takes OpenType feature tags (e.g. `['smcp', '-liga']`).

        Example:
            ```python
            shaped = font.shape("Hello", location={"wght": 700}, direction="ltr", script="Latn", language="en")
            ```
        """
        ttf_bytes = self.compile(subset=subset, skip_features=skip_features)
        raw = self._backend.shape_ttf(
            ttf_bytes,
            str(text),
            variations=[(str(k), float(v)) for k, v in (location or {}).items()] or None,
            features=[str(f) for f in (features or ())] or None,
            direction=direction,
            script=script,
            language=language,
        )
        return [ShapedGlyph(**item) for item in raw]

    def _summary(self) -> dict[str, Any]:
        return self._backend.font_summary()

    def _glyph_json(self, glyph_name: str) -> dict[str, Any] | None:
        return self._backend.glyph_json(glyph_name)

    def _drawing_json(self, glyph_name: str, drawing_id: str) -> dict[str, Any]:
        return self._backend.drawing_json(glyph_name, drawing_id)

    @property
    def upm(self) -> int:
        """Units per em (e.g. `1000` or `2048`)."""
        return int(self._summary()["upm"])

    @upm.setter
    def upm(self, value: int) -> None:
        self._backend.set_upm(int(value))

    @property
    def version(self) -> tuple[int, int]:
        """Font version as `(major, minor)`."""
        v = self._summary().get("version") or (1, 0)
        return (int(v[0]), int(v[1]))

    @version.setter
    def version(self, value: tuple[int, int]) -> None:
        self._backend.set_version(int(value[0]), int(value[1]))

    @property
    def note(self) -> str | None:
        """Optional free-form font note."""
        return self._summary().get("note")

    @note.setter
    def note(self, value: str | None) -> None:
        self._backend.set_note(None if value is None else str(value))

    @property
    def date(self) -> str | None:
        """Font creation date as an ISO-8601 / RFC 3339 timestamp string."""
        return self._summary().get("date")

    @date.setter
    def date(self, value: str) -> None:
        self._backend.set_date(str(value))

    @property
    def custom_ot_values(self) -> dict[str, JsonValue]:
        """Live font-wide OpenType table overrides dict mutated in-place (`font.custom_ot_values["os2_vendor_id"] = "CPCH"`, `del font.custom_ot_values["os2_vendor_id"]`). Uses Babelfont snake_case keys such as `os2_vendor_id`, `os2_weight_class`, `os2_width_class`, `os2_fs_selection`, `post_italic_angle`, `hhea_ascender`."""
        return _AttrDictProxy(  # type: ignore[return-value]
            read_fn=lambda: self._summary().get("custom_ot_values") or {},
            write_fn=lambda k, v: self._backend.set_custom_ot_value(str(k), v),
            delete_fn=lambda k: self._backend.set_custom_ot_value(str(k), None),
        )

    @property
    def names(self) -> FontNames:
        """Live view over OpenType name table fields (`font.names.family_name['dflt']`)."""
        return FontNames(self)

    @property
    def features(self) -> Features:
        """Live view and editor over OpenType `classes`, `prefixes`, and `features`."""
        return Features(self)

    @property
    def axes(self) -> Sequence[Axis]:
        """Ordered variation axes in the font."""
        return _ReadOnlySequence([
            Axis(self, str(ax.get("tag") or ax.get("id"))) for ax in self._summary()["axes"]
        ])

    @property
    def stations(self) -> Sequence[Station]:
        """Ordered stations (designspace masters) in the font."""
        return _ReadOnlySequence([Station(self, str(st["id"])) for st in self._summary()["stations"]])

    @property
    def instances(self) -> Sequence[Instance]:
        """Ordered named instances in the font."""
        return _ReadOnlySequence([Instance(self, str(inst["id"])) for inst in self._summary()["instances"]])

    @property
    def glyphs(self) -> _GlyphCollection:
        """Live glyph collection supporting index and name lookup (`font.glyphs['a']`)."""
        return _GlyphCollection(self)

    @property
    def first_kern_groups(self) -> dict[str, list[str]]:
        """First-side (left in LTR, right in RTL) kerning groups mapping group name to glyph names."""
        return dict(self._summary()["first_kern_groups"])

    @first_kern_groups.setter
    def first_kern_groups(self, value: dict[str, list[str]]) -> None:
        self._backend.set_kern_groups(True, value)

    @property
    def second_kern_groups(self) -> dict[str, list[str]]:
        """Second-side (right in LTR, left in RTL) kerning groups mapping group name to glyph names."""
        return dict(self._summary()["second_kern_groups"])

    @second_kern_groups.setter
    def second_kern_groups(self, value: dict[str, list[str]]) -> None:
        self._backend.set_kern_groups(False, value)

    # ── Lookup methods (`find*`) ─────────────────────────────────────────────

    def findAxisByTag(self, tag: str) -> Axis | None:
        """Find an axis by its 4-character OpenType tag (e.g. `'wght'`)."""
        return Axis(self, tag) if any(ax.get("tag") == tag for ax in self._summary()["axes"]) else None

    def findAxisById(self, axis_id: str) -> Axis | None:
        """Find an axis by its ID."""
        for ax in self._summary()["axes"]:
            if ax.get("id") == axis_id:
                return Axis(self, str(ax.get("tag") or ax.get("id")))
        return None

    def findAxisByName(self, name: str) -> Axis | None:
        """Find an axis by its localized name (checks default language first)."""
        axes = self._summary()["axes"]
        for ax in axes:
            if _i18n_name_matches_default(ax.get("name"), name):
                return Axis(self, str(ax.get("tag") or ax.get("id")))
        for ax in axes:
            if _i18n_name_matches_any(ax.get("name"), name):
                return Axis(self, str(ax.get("tag") or ax.get("id")))
        return None

    def findStation(self, station_id: str) -> Station | None:
        """Find a station by ID."""
        return Station(self, station_id) if any(st.get("id") == station_id for st in self._summary()["stations"]) else None

    findStationById = findStation

    def findStationByName(self, name: str) -> Station | None:
        """Find a station by its localized name (checks default language first)."""
        stations = self._summary()["stations"]
        for st in stations:
            if _i18n_name_matches_default(st.get("name"), name):
                return Station(self, str(st["id"]))
        for st in stations:
            if _i18n_name_matches_any(st.get("name"), name):
                return Station(self, str(st["id"]))
        return None

    def findInstance(self, instance_id: str) -> Instance | None:
        """Find a named instance by ID."""
        return Instance(self, instance_id) if any(inst.get("id") == instance_id for inst in self._summary()["instances"]) else None

    findInstanceById = findInstance

    def findInstanceByName(self, name: str) -> Instance | None:
        """Find a named instance by its localized name (checks default language first)."""
        instances = self._summary()["instances"]
        for inst in instances:
            if _i18n_name_matches_default(inst.get("name"), name):
                return Instance(self, str(inst["id"]))
        for inst in instances:
            if _i18n_name_matches_any(inst.get("name"), name):
                return Instance(self, str(inst["id"]))
        return None

    def findGlyph(self, name: str) -> Glyph | None:
        """Find a glyph by name."""
        return Glyph(self, name) if self._glyph_json(name) is not None else None

    def findGlyphByCodepoint(self, codepoint: int) -> Glyph | None:
        """Find a glyph by Unicode codepoint."""
        name = self._backend.find_glyph_by_codepoint(int(codepoint))
        return Glyph(self, name) if name is not None else None

    # ── Font mutations & queries ─────────────────────────────────────────────

    def addStation(
        self,
        location: dict[str, float] | None = None,
        *,
        name: str | None = None,
        metric_template_station_id: str | None = None,
        station_id: str | None = None,
    ) -> Station:
        """Add a new station at `location` with interpolated drawings and automatic composite recomposition."""
        request: dict[str, Any] = {}
        if location is not None:
            request["location"] = {str(k): float(v) for k, v in location.items()}
        if name is not None:
            request["stationName"] = str(name)
        if metric_template_station_id is not None:
            request["metricTemplateStationId"] = str(metric_template_station_id)
        if station_id is not None:
            request["stationId"] = str(station_id)
        res = self._backend.add_station(request)
        return Station(self, str(res["stationId"]))

    def removeStations(self, station_ids: Iterable[str]) -> RemoveStationsResult:
        """Remove one or more stations, restoring former free drawings and relinking/removing backgrounds."""
        return self._backend.remove_stations([str(sid) for sid in station_ids])

    def removeStation(self, station_id: str) -> RemoveStationsResult:
        """Remove a single station by ID."""
        return self.removeStations([station_id])

    def reorderStations(self, station_ids: Iterable[str]) -> None:
        """Reorder stations to match `station_ids`."""
        self._backend.reorder_stations([str(sid) for sid in station_ids])

    def removeAxis(self, tag_or_id: str) -> None:
        """Remove an axis by tag or ID, cleaning up locations and feature-variation rules."""
        self._backend.remove_axis(str(tag_or_id))

    def reorderAxes(self, tags_or_ids: Iterable[str]) -> None:
        """Reorder axes by tag or ID permutation, remapping feature-variation rules."""
        self._backend.reorder_axes([str(x) for x in tags_or_ids])

    def addInstance(
        self,
        name: str | dict[str, str],
        location: dict[str, float] | None = None,
        *,
        linked_style: str | None = None,
        instance_id: str | None = None,
    ) -> Instance:
        """Add a named instance to the font."""
        name_dict = (
            {"dflt": str(name)}
            if isinstance(name, str)
            else {str(k): str(v) for k, v in name.items()}
        )
        loc_list = [(str(k), float(v)) for k, v in (location or {}).items()]
        iid = self._backend.add_instance(name_dict, loc_list, linked_style, instance_id)
        return Instance(self, iid)

    def removeInstance(self, instance_id: str) -> None:
        """Remove a named instance by ID."""
        self._backend.remove_instance(str(instance_id))

    def reorderInstances(self, instance_ids: Iterable[str]) -> None:
        """Reorder named instances to match `instance_ids`."""
        self._backend.reorder_instances([str(iid) for iid in instance_ids])

    def addAxis(
        self,
        tag: str,
        name: str | None = None,
        *,
        min: float | None = None,
        default: float | None = None,
        max: float | None = None,
        map: list[tuple[float, float]] | None = None,
        existing_value: float = 0.0,
        copies: list[AxisStationCopy] | None = None,
        copy_kerning: bool = True,
        copy_free_drawings: bool = True,
        copy_instances: bool = False,
    ) -> Axis:
        """Add an axis (and optionally copy existing stations, drawings, and instances) in pure Rust.

        Example:
            ```python
            axis = font.addAxis("wght", "Weight", min=400, default=400, max=700, existing_value=400)
            ```
        """
        request: dict[str, Any] = {
            "tag": str(tag),
            "existingValue": float(existing_value),
            "copyKerning": bool(copy_kerning),
            "copyFreeDrawings": bool(copy_free_drawings),
            "copyInstances": bool(copy_instances),
        }
        if name is not None:
            request["name"] = str(name)
        if min is not None:
            request["min"] = float(min)
        if default is not None:
            request["default"] = float(default)
        if max is not None:
            request["max"] = float(max)
        if map is not None:
            request["map"] = [[float(u), float(d)] for u, d in map]
        if copies:
            request["copies"] = list(copies)
        res = self._backend.add_axis(request)
        return Axis(self, str(res["axisTag"]))

    def addGlyph(
        self,
        name: str,
        category: GlyphCategory | str = "Base",
        *,
        codepoints: list[int] | None = None,
    ) -> Glyph:
        """Add a new glyph to the font. `codepoints` are integer Unicode values (e.g. `[0x0041]`, not `'U+0041'`)."""
        self._backend.add_glyph(str(name), str(category), list(codepoints or []))
        return Glyph(self, str(name))

    def duplicateGlyph(self, glyph: Glyph, new_name: str) -> Glyph:
        """Duplicate `glyph` under `new_name`."""
        self._backend.duplicate_glyph(glyph.name, str(new_name))
        return Glyph(self, str(new_name))

    def renameGlyphs(self, rename_map: Iterable[tuple[str, str]] | dict[str, str]) -> None:
        """Simultaneously rename glyphs and update all font-owned references."""
        pairs = (
            [(str(k), str(v)) for k, v in rename_map.items()]
            if isinstance(rename_map, dict)
            else [(str(a), str(b)) for a, b in rename_map]
        )
        self._backend.rename_glyphs(pairs)

    def preflightDeleteGlyphs(self, names: Iterable[str]) -> DeleteGlyphsPreflight:
        """Count cleanup hits for a proposed glyph deletion."""
        return self._backend.preflight_delete_glyphs([str(n) for n in names])

    def deleteGlyphs(self, names: Iterable[str]) -> int:
        """Delete glyphs and clean all font-owned references."""
        return self._backend.delete_glyphs([str(n) for n in names])

    def findDirectGlyphsUsingComponent(self, component_glyph_name: str) -> list[str]:
        """Return glyph names that directly reference `component_glyph_name`."""
        return self._backend.find_direct_component_dependents(str(component_glyph_name))

    def collectComponentDependentGlyphs(self, seeds: Iterable[str]) -> set[str]:
        """Return all glyphs that transitively depend on any glyph in `seeds`."""
        return self._backend.collect_component_dependent_glyphs([str(s) for s in seeds])

    def preflightManualComponentConversion(self) -> ManualConversionPreflight:
        """Preflight which manual composites can be converted to automatic alignment."""
        return self._backend.preflight_manual_component_conversion()

    def convertMatchingManualComponentsToAutomatic(self) -> ManualConversionPreflight:
        """Convert eligible manual composites to automatic alignment."""
        return self._backend.convert_matching_manual_components_to_automatic()

    def convertToCounterpunch(
        self,
        *,
        rename_glyphs: bool = True,
        automatic_components: bool = True,
        automatic_kerning_groups: bool = True,
        kerning_groups_mode: KerningGroupAutoMode = "fill-missing",
        automatic_features: bool = True,
        codepoint_names: dict[int, str] | None = None,
        extra_renames: dict[str, str] | None = None,
        kerning_skill_hints: dict[str, KerningSkillHint] | None = None,
        generated_features: list[GeneratedFeatureSpec] | None = None,
    ) -> ConvertToCounterpunchResult:
        """Run Convert to Counterpunch in pure Rust (glyph renames, automatic
        components, automatic kerning groups with `kerning_groups_mode` set to
        `'fill-missing'` or `'replace-all'`, and automatic OpenType features)."""
        options: dict[str, Any] = {
            "renameGlyphs": bool(rename_glyphs),
            "automaticComponents": bool(automatic_components),
            "automaticKerningGroups": bool(automatic_kerning_groups),
            "kerningGroupsMode": str(kerning_groups_mode),
            "automaticFeatures": bool(automatic_features),
        }
        resolved_codepoint_names = codepoint_names
        if resolved_codepoint_names is None and rename_glyphs:
            from counterpunch._glyph_data import codepoint_name_map

            cp_map = codepoint_name_map()
            resolved_codepoint_names = {}
            for g in self.glyphs:
                for cp in g.codepoints:
                    if cp in cp_map:
                        resolved_codepoint_names[cp] = cp_map[cp]
        inputs: dict[str, Any] = {
            "codepointNames": {
                str(int(k)): str(v) for k, v in (resolved_codepoint_names or {}).items()
            },
            "extraRenames": {
                str(k): str(v) for k, v in (extra_renames or {}).items()
            },
            "kerningSkillHints": dict(kerning_skill_hints or {}),
            "generatedFeatures": list(generated_features or []),
        }
        return self._backend.convert_to_counterpunch(options, inputs)

    def rebuildAutomaticCompositesForKerningGroupMembership(
        self, pair_side: KerningPairSide, glyph_names: Iterable[str]
    ) -> set[str]:
        """Rebuild automatic ligatures affected by a kerning-group membership change."""
        return self._backend.recompose_for_kerning_group_membership(pair_side, [str(n) for n in glyph_names])

    @property
    def counterpunchManagesKerningGroups(self) -> bool:
        """Whether Counterpunch manages automatic kerning groups on this font."""
        return self._backend.counterpunch_manages_kerning_groups()

    def setCounterpunchManagesKerningGroups(self, enabled: bool) -> None:
        """Enable or disable Counterpunch-managed kerning groups on this font."""
        self._backend.set_counterpunch_manages_kerning_groups(bool(enabled))

    def renameKerningGroup(
        self, pair_side: KerningPairSide, old_name: str, new_name: str
    ) -> KerningGroupRenameResult:
        """Rename a kerning group (`'first'` or `'second'`) and update all referencing pairs."""
        return self._backend.rename_kerning_group(pair_side == "first", str(old_name), str(new_name))

    def mergeKerningGroups(
        self, pair_side: KerningPairSide, source_name: str, target_name: str
    ) -> KerningGroupMergeResult:
        """Merge `source_name` kerning group into `target_name` and migrate non-conflicting pairs."""
        return self._backend.merge_kerning_groups(pair_side == "first", str(source_name), str(target_name))

    def deleteKerningGroup(self, pair_side: KerningPairSide, group_name: str) -> int:
        """Delete a kerning group (`'first'` or `'second'`) and remove all referencing pairs across all stations."""
        return self._backend.delete_kerning_group(pair_side == "first", str(group_name))

    def planAutomaticKerningGroups(
        self,
        *,
        mode: KerningGroupAutoMode = "fill-missing",
        hints: dict[str, KerningSkillHint] | None = None,
    ) -> KerningGroupPlan:
        """Preflight automatic kerning group assignments across the font."""
        return self._backend.plan_automatic_kerning_groups(str(mode), hints)

    def applyAutomaticKerningGroups(
        self,
        *,
        mode: KerningGroupAutoMode = "fill-missing",
        hints: dict[str, KerningSkillHint] | None = None,
        enable_managed: bool = True,
    ) -> KerningGroupPlan:
        """Assign automatic kerning groups across the font."""
        return self._backend.apply_automatic_kerning_groups(
            str(mode), hints, bool(enable_managed)
        )

    @property
    def counterpunchManagesFeatures(self) -> bool:
        """Whether Counterpunch manages automatic OpenType features on this font."""
        return self._backend.counterpunch_manages_features()

    def setCounterpunchManagesFeatures(self, enabled: bool) -> None:
        """Enable or disable Counterpunch-managed automatic OpenType features."""
        self._backend.set_counterpunch_manages_features(bool(enabled))

    def incompatibleGlyphs(self) -> list[str]:
        """Return names of all glyphs with incompatible outlines across stations."""
        return self._backend.incompatible_glyph_names()

    def wrongContourDirectionGlyphs(self) -> list[str]:
        """Return names of all glyphs with wrong contour winding direction."""
        return self._backend.wrong_contour_direction_glyph_names()

    def qaIssues(self) -> dict[str, list[QaMessage]]:
        """Return a mapping of glyph names to their QA warning messages."""
        issues: dict[str, list[QaMessage]] = {}
        incompatible = set(self.incompatibleGlyphs())
        wrong_dir = set(self.wrongContourDirectionGlyphs())
        for name in sorted(incompatible | wrong_dir):
            msgs: list[QaMessage] = []
            if name in incompatible:
                msgs.append(
                    {
                        "sourceId": "auto-qa",
                        "severity": "warning",
                        "checkId": "incompatible_outlines",
                        "messageId": f"{name}:incompatible_outlines",
                        "message": "Outlines are incompatible across stations",
                    }
                )
            if name in wrong_dir:
                msgs.append(
                    {
                        "sourceId": "auto-qa",
                        "severity": "warning",
                        "checkId": "wrong_contour_direction",
                        "messageId": f"{name}:wrong_contour_direction",
                        "message": "Contour winding direction is reversed",
                    }
                )
            issues[name] = msgs
        return issues

    def planKerningPairCleanup(self) -> KerningPairCleanupPlan:
        """Preflight kerning-pair promotion and redundant-exception cleanup."""
        return self._backend.plan_kerning_pair_cleanup()

    def cleanUpKerningPairs(self) -> KerningPairCleanupPlan:
        """Promote unambiguous glyph pairs to group pairs and remove redundant exceptions."""
        return self._backend.apply_kerning_pair_cleanup()

    def getPluginSetting(self, plugin_id: str, setting_id: str) -> JsonValue:
        """Read a font-stored plugin setting."""
        return self._backend.get_plugin_setting(str(plugin_id), str(setting_id))

    def setPluginSetting(self, plugin_id: str, setting_id: str, value: JsonValue) -> None:
        """Write a font-stored plugin setting."""
        self._backend.set_plugin_setting(str(plugin_id), str(setting_id), value)

    def positioningRules(self) -> dict[str, JsonValue]:
        """Contextual positioning rules in the feature code.

        Returns `rules`, and `numbers` with the number values they use per
        station id.

        Example:
            ```python
            for rule in font.positioningRules()["rules"]:
                print(rule["id"], rule["code"])
            ```
        """
        return self._backend.positioning_rules()

    def featureClassesWith(self, glyphName: str) -> list[tuple[str, int]]:
        """Feature classes a glyph is in, smallest first, as (name, member count)."""
        return self._backend.feature_classes_with(glyphName)

    def matchPositioningRules(self, runs: Iterable[Iterable[str]]) -> list[dict[str, JsonValue]]:
        """Where the rules apply in runs of glyph names, given in logical order."""
        return self._backend.match_positioning_rules([[str(n) for n in run] for run in runs])

    def editPositioningRule(self, edit: dict[str, JsonValue]) -> str | None:
        """Create, change or delete a contextual positioning rule in the feature code.

        Returns the rule’s id, or `None` after a deletion.

        Example:
            ```python
            font.editPositioningRule({
                "op": "create",
                "kind": "marks",
                "slots": [
                    {"code": "behDotless-ar.init"},
                    {"code": "@behdotbelow", "moves": True},
                    {"code": "dal-ar.fina reh-ar.fina"},
                ],
                "lookPastMarks": True,
                "value": {
                    "slot": 1,
                    "stationId": font.stations[0].id,
                    "amounts": [-30, None, None, None],
                },
            })
            ```
        """
        return self._backend.edit_positioning_rule(edit)

    def analyzeOpenTypeCode(self, code: str) -> OpenTypeCodeAnalysis:
        """Analyze OpenType feature code for GSUB/GPOS rules."""
        return self._backend.analyze_opentype_code(str(code))

    def _identity_key(self) -> tuple[Any, ...]:
        return (self._backend.identity,)

    def __repr__(self) -> str:
        s = self._summary()
        family_name = _format_repr_name((s.get("names") or {}).get("family_name"))
        station_count = len(s.get("stations") or [])
        info = f" {len(s.get('axes') or [])} axes, {station_count} stations" if station_count > 1 else ""
        return f'<Font "{family_name}" {len(s.get("glyph_order") or [])} glyphs{info}>'


def shape_ttf_bytes(
    ttf_bytes: bytes,
    text: str,
    *,
    location: dict[str, float] | None = None,
    features: Iterable[str] | None = None,
    direction: str | None = None,
    script: str | None = None,
    language: str | None = None,
) -> list[ShapedGlyph]:
    """Shape `text` directly against compiled TTF/OTF bytes via pure-Rust `harfrust`."""
    from counterpunch import _core

    raw = json.loads(
        _core.shape_ttf(
            bytes(ttf_bytes),
            str(text),
            [(str(k), float(v)) for k, v in (location or {}).items()],
            [str(f) for f in (features or ())],
            direction,
            script,
            language,
        )
    )
    return [ShapedGlyph(**item) for item in raw]
