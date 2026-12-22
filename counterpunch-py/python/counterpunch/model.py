"""Handle-based Python Font Object Model backed directly by Rust `counterpunch._core`.

Every Python object (`Font`, `Glyph`, `Drawing`, `Path`, `Node`, `Component`,
`Anchor`, `Guide`, `Axis`, `Station`, `Instance`, `FeatureVariationGlyph`) holds
only an opaque integer `font_handle` + stable identifier; zero font geometry or
JSON copies are retained in Python memory.
"""

from __future__ import annotations

from collections import OrderedDict
from collections.abc import Iterator, MutableMapping, MutableSequence, Sequence
from dataclasses import dataclass
import json
import math
from pathlib import Path as FsPath
from typing import Any, Callable, Iterable, Literal, TypeVar

T = TypeVar("T")

from counterpunch import _core
from counterpunch.cloud import (
    CloudProgressReporter,
    ProgressCallback,
    fetch_cloud_room_documents,
    resolve_api_token,
    seed_cloud_room,
)


def _format_repr_number(value: float | int) -> str:
    """Match JS `String(Number(value.toFixed(4)))` in `babelfont-model.ts`."""
    rounded = round(float(value), 4)
    if rounded == 0.0:
        return "0"
    if rounded.is_integer():
        return str(int(rounded))
    text = f"{rounded:.4f}".rstrip("0").rstrip(".")
    return "0" if text in ("", "-0") else text


def _format_repr_degrees(radians: float) -> str:
    return f"{_format_repr_number((float(radians) * 180.0) / math.pi)}°"


def _format_repr_location(location: Any) -> str:
    if not location:
        return ""
    items = location.items() if hasattr(location, "items") else []
    return " ".join(f"{axis}={_format_repr_number(float(val))}" for axis, val in items)


def _format_repr_name(name: Any) -> str:
    if isinstance(name, str):
        return name
    if hasattr(name, "as_dict"):
        name = name.as_dict()
    if isinstance(name, dict):
        for k in ("dflt", "en"):
            if name.get(k):
                return str(name[k])
        for val in name.values():
            if val:
                return str(val)
    return "unnamed"


def _data_prop(key: str, coerce: Callable[[Any], Any] | None = None, default: Any = None) -> property:
    def _get(self: Any) -> Any:
        raw = self._data().get(key, default) if default is not None or coerce is None else self._data()[key]
        return coerce(raw) if coerce is not None else raw
    return property(_get)


def _dict_prop(key: str) -> property:
    return property(lambda self: _AttrDictProxy(read_fn=lambda: self._data().get(key) or {}))


@dataclass(frozen=True)
class ShapedGlyph:
    glyph_id: int
    glyph_name: str
    cluster: int
    x_advance: int
    y_advance: int
    x_offset: int
    y_offset: int


def _normalize_kerning_key(key: Any) -> str:
    return f"{key[0]}:{key[1]}" if isinstance(key, tuple) and len(key) == 2 else str(key)


def _resolve_index(items: Sequence[Any], index: int) -> int:
    n = len(items)
    idx = index if index >= 0 else n + index
    if idx < 0 or idx >= n:
        raise IndexError(index)
    return idx


class _SequenceProxy(Sequence[T]):
    """Shared Sequence implementation for read-only and deletable live sequence views."""

    def _items_list(self) -> list[T]:
        raise NotImplementedError

    def __len__(self) -> int:
        return len(self._items_list())
    def __getitem__(self, index: int | slice) -> Any:
        return self._items_list()[index]

    def __iter__(self) -> Iterator[T]:
        return iter(self._items_list())
    def __contains__(self, value: object) -> bool:
        return value in self._items_list()
    def __eq__(self, other: object) -> bool:
        if isinstance(other, _SequenceProxy):
            return self._items_list() == other._items_list()
        if isinstance(other, (list, tuple)):
            return self._items_list() == list(other)
        return NotImplemented

    def to_py(self) -> list[T]:
        return self._items_list()

    def __repr__(self) -> str:
        return repr(self._items_list())

    __str__ = __repr__


class _ReadOnlySequence(_SequenceProxy[T]):
    def __init__(self, items: list[T]) -> None:
        self._items = tuple(items)

    def _items_list(self) -> list[T]:
        return list(self._items)


class _DeletableSequence(_SequenceProxy[T]):
    def __init__(self, read_fn: Callable[[], list[T]], delete_fn: Callable[[int], None]) -> None:
        self._read_fn = read_fn
        self._delete_fn = delete_fn

    def _items_list(self) -> list[T]:
        return self._read_fn()
    def __delitem__(self, index: int) -> None:
        self._delete_fn(_resolve_index(self._read_fn(), index))
    def pop(self, index: int = -1) -> T:
        items = self._read_fn()
        idx = _resolve_index(items, index)
        item = items[idx]
        self._delete_fn(idx)
        return item


class _CodepointsProxy(MutableSequence[int]):
    """Live MutableSequence over `glyph.codepoints`."""
    def __init__(self, font: Font, glyph_name: str) -> None:
        self._font = font
        self._glyph_name = glyph_name

    def _read(self) -> list[int]:
        g = self._font._glyph_json(self._glyph_name)
        if g is None:
            raise KeyError(f"Glyph '{self._glyph_name}' not found")
        return [int(cp) for cp in (g.get("codepoints") or [])]
    def _write(self, cps: list[int]) -> None:
        _core.set_glyph_codepoints(self._font._handle, self._glyph_name, [int(cp) for cp in cps])

    def __len__(self) -> int:
        return len(self._read())
    def __getitem__(self, index: int | slice) -> Any:
        return self._read()[index]
    def __setitem__(self, index: int | slice, value: Any) -> None:
        cps = self._read()
        cps[index] = [int(v) for v in value] if isinstance(index, slice) else int(value)
        self._write(cps)
    def __delitem__(self, index: int | slice) -> None:
        cps = self._read()
        del cps[index]
        self._write(cps)
    def insert(self, index: int, value: int) -> None:
        cps = self._read()
        cps.insert(index, int(value))
        self._write(cps)
    def __eq__(self, other: object) -> bool:
        if isinstance(other, _CodepointsProxy):
            return self._read() == other._read()
        if isinstance(other, (list, tuple)):
            return self._read() == list(other)
        return NotImplemented

    def to_py(self) -> list[int]:
        return self._read()

    def __repr__(self) -> str:
        return repr(self._read())

    __str__ = __repr__


class _AttrDictProxy(MutableMapping[str, Any]):
    """Live mapping supporting both subscript (`m["A:V"]`) and attribute (`m.dflt`) access."""

    def __init__(
        self,
        read_fn: Callable[[], dict[str, Any]],
        write_fn: Callable[[str, Any], None] | None = None,
        delete_fn: Callable[[str], None] | None = None,
        normalize_key: Callable[[Any], str] | None = None,
    ) -> None:
        object.__setattr__(self, "_read_fn", read_fn)
        object.__setattr__(self, "_write_fn", write_fn)
        object.__setattr__(self, "_delete_fn", delete_fn)
        object.__setattr__(self, "_normalize_key", normalize_key)
    def _norm(self, key: Any) -> Any:
        norm = object.__getattribute__(self, "_normalize_key")
        return norm(key) if norm is not None else key

    def as_dict(self) -> dict[str, Any]:
        return dict(self._read_fn())

    to_py = as_dict
    def __getitem__(self, key: Any) -> Any:
        k, data = self._norm(key), self._read_fn()
        if k not in data:
            raise KeyError(key)
        return data[k]
    def __setitem__(self, key: Any, value: Any) -> None:
        if self._write_fn is None:
            raise TypeError("This mapping is read-only")
        self._write_fn(self._norm(key), value)
    def __delitem__(self, key: Any) -> None:
        if self._delete_fn is None:
            raise TypeError("This mapping does not support item deletion")
        k = self._norm(key)
        if k not in self._read_fn():
            raise KeyError(key)
        self._delete_fn(k)

    def __iter__(self) -> Iterator[str]:
        return iter(self._read_fn())

    def __len__(self) -> int:
        return len(self._read_fn())
    def __contains__(self, key: object) -> bool:
        return self._norm(key) in self._read_fn()
    def __getattr__(self, name: str) -> Any:
        if name.startswith("_"):
            raise AttributeError(name)
        data = self._read_fn()
        if name in data:
            return data[name]
        raise AttributeError(name)
    def __setattr__(self, name: str, value: Any) -> None:
        if name.startswith("_"):
            object.__setattr__(self, name, value)
        else:
            self[name] = value
    def __delattr__(self, name: str) -> None:
        if name.startswith("_"):
            object.__delattr__(self, name)
        else:
            del self[name]
    def __or__(self, other: Any) -> dict[str, Any]:
        if isinstance(other, (dict, MutableMapping)):
            return {**self.as_dict(), **other}
        return NotImplemented
    def __ror__(self, other: Any) -> dict[str, Any]:
        if isinstance(other, (dict, MutableMapping)):
            return {**dict(other), **self.as_dict()}
        return NotImplemented

    def __repr__(self) -> str:
        return repr(self.as_dict())

    __str__ = __repr__


class _FontNamesProxy:
    def __init__(self, font: Font) -> None:
        self._font = font

    @staticmethod
    def _canonical_field(field: str) -> str:
        return "typographic_subfamily" if field == "style_name" else field
    def _field_proxy(self, field: str) -> _AttrDictProxy:
        canonical = self._canonical_field(field)
        return _AttrDictProxy(
            read_fn=lambda: self._font._summary()["names"].get(canonical) or {},
            write_fn=lambda lang, val: _core.set_font_name(self._font._handle, canonical, lang, str(val)),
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

    def as_dict(self) -> dict[str, Any]:
        return dict(self._font._summary()["names"])

    to_py = as_dict

    def __repr__(self) -> str:
        return repr(self.as_dict())

    __str__ = __repr__


class _FeaturesProxy:
    def __init__(self, font: Font) -> None:
        self._font = font

    @property
    def classes(self) -> dict[str, Any]:
        return dict(self._font._summary()["features"].get("classes") or {})

    @property
    def prefixes(self) -> dict[str, Any]:
        return dict(self._font._summary()["features"].get("prefixes") or {})

    @property
    def features(self) -> list[Any]:
        return list(self._font._summary()["features"].get("features") or [])

    def to_py(self) -> dict[str, Any]:
        return dict(self._font._summary()["features"])

    def __repr__(self) -> str:
        return repr(self.to_py())

    __str__ = __repr__


class _TransformProxy:
    def __init__(self, font: Font, glyph_name: str, drawing_id: str, shape_index: int) -> None:
        self._font, self._glyph_name, self._drawing_id, self._shape_index = (
            font, glyph_name, drawing_id, shape_index
        )

    def _data(self) -> dict[str, Any]:
        return self._font._drawing_json(self._glyph_name, self._drawing_id)["shapes"][self._shape_index].get("transform") or {}
    def _pair(self, key: str, default: tuple[float, float]) -> list[float]:
        val = self._data().get(key)
        return [float(val[0]), float(val[1])] if val else [default[0], default[1]]
    def _set(self, **kwargs: Any) -> None:
        _core.set_component_transform(
            self._font._handle, self._glyph_name, self._drawing_id, self._shape_index, **kwargs
        )

    translation = property(
        lambda self: self._pair("translation", (0.0, 0.0)),
        lambda self, v: self._set(translation=(float(v[0]), float(v[1]))),
    )
    scale = property(
        lambda self: self._pair("scale", (1.0, 1.0)),
        lambda self, v: self._set(scale=(float(v[0]), float(v[1]))),
    )
    rotation = property(
        lambda self: float(self._data().get("rotation", 0.0)),
        lambda self, v: self._set(rotation=float(v)),
    )
    skew = property(
        lambda self: self._pair("skew", (0.0, 0.0)),
        lambda self, v: self._set(skew=(float(v[0]), float(v[1]))),
    )

    def as_dict(self) -> dict[str, Any]:
        return {"translation": self.translation, "scale": self.scale, "rotation": self.rotation, "skew": self.skew}

    to_py = as_dict

    def __repr__(self) -> str:
        return repr(self.as_dict())

    __str__ = __repr__


class _HandleProxy:
    def _identity_key(self) -> tuple[Any, ...]:
        raise NotImplementedError
    def __eq__(self, other: object) -> bool:
        return isinstance(other, type(self)) and self._identity_key() == other._identity_key()

    def __hash__(self) -> int:
        return hash((type(self).__name__, *self._identity_key()))

    def __str__(self) -> str:
        return self.__repr__()


class _ShapeProxy(_HandleProxy):
    def __init__(self, font: Font, glyph_name: str, drawing_id: str, shape_index: int) -> None:
        self._font, self._glyph_name, self._drawing_id, self._shape_index = (
            font, glyph_name, drawing_id, shape_index
        )

    def _data(self) -> dict[str, Any]:
        return self._font._drawing_json(self._glyph_name, self._drawing_id)["shapes"][self._shape_index]

    def _identity_key(self) -> tuple[Any, ...]:
        return (self._font._handle, self._glyph_name, self._drawing_id, self._shape_index)


class Axis(_HandleProxy):
    def __init__(self, font: Font, axis_tag: str) -> None:
        self._font, self._tag = font, axis_tag

    def _data(self) -> dict[str, Any]:
        for ax in self._font._summary()["axes"]:
            if ax.get("tag") == self._tag or ax.get("id") == self._tag:
                return ax
        raise KeyError(f"Axis '{self._tag}' not found")

    @property
    def id(self) -> str:
        return str(self._data().get("id") or self._tag)

    tag = _data_prop("tag", str)
    name = _dict_prop("name")
    min = _data_prop("min", float)
    default = _data_prop("default", float)
    max = _data_prop("max", float)

    def _identity_key(self) -> tuple[Any, ...]:
        return (self._font._handle, self._tag)

    def __repr__(self) -> str:
        d = self._data()
        lo = _format_repr_number(d["min"]) if d.get("min") is not None else "?"
        df = _format_repr_number(d["default"]) if d.get("default") is not None else "?"
        hi = _format_repr_number(d["max"]) if d.get("max") is not None else "?"
        return f'<Axis "{_format_repr_name(d.get("name"))}" tag="{self.tag}" {lo}-{df}-{hi}>'


class Guide:
    def __init__(self, data: dict[str, Any]) -> None:
        self._data = data

    id = property(lambda self: self._data.get("id"))
    name = property(lambda self: self._data.get("name"))
    pos = property(lambda self: self._data.get("pos"))
    def __eq__(self, other: object) -> bool:
        if not isinstance(other, Guide):
            return False
        return self.id == other.id if (self.id and other.id) else self._data == other._data

    def __hash__(self) -> int:
        return hash(("Guide", self.id if self.id else json.dumps(self._data, sort_keys=True)))

    def __repr__(self) -> str:
        name = f' "{self.name}"' if self.name else ""
        pos = self.pos if isinstance(self.pos, dict) else {}
        x, y, angle = pos.get("x", 0), pos.get("y", 0), pos.get("angle", 0)
        angle_str = _format_repr_number(angle)
        angle_text = f" angle={angle_str}°" if angle_str != "0" else ""
        return f"<Guide{name} ({_format_repr_number(x)}, {_format_repr_number(y)}){angle_text}>"

    __str__ = __repr__


class Station(_HandleProxy):
    def __init__(self, font: Font, station_id: str) -> None:
        self._font, self._id = font, station_id

    def _data(self) -> dict[str, Any]:
        for st in self._font._summary()["stations"]:
            if st.get("id") == self._id:
                return st
        raise KeyError(f"Station '{self._id}' not found")

    id = property(lambda self: self._id)
    name = _dict_prop("name")
    location = _dict_prop("location")

    @property
    def metrics(self) -> _AttrDictProxy:
        return _AttrDictProxy(
            read_fn=lambda: self._data().get("metrics") or {},
            write_fn=lambda k, v: _core.set_station_metric(self._font._handle, self._id, k, int(round(float(v)))),
        )

    @property
    def guides(self) -> Sequence[Guide]:
        return _ReadOnlySequence([Guide(g) for g in (self._data().get("guides") or [])])
    def _kerning_proxy(self, field: str, setter: Callable[[int, str, str, int | None], None]) -> _AttrDictProxy:
        return _AttrDictProxy(
            read_fn=lambda: self._data().get(field) or {},
            write_fn=lambda k, v: setter(self._font._handle, self._id, k, int(round(float(v)))),
            delete_fn=lambda k: setter(self._font._handle, self._id, k, None),
            normalize_key=_normalize_kerning_key,
        )

    kerning = property(lambda self: self._kerning_proxy("kerning", _core.set_kerning_pair))
    kerning_rtl = property(lambda self: self._kerning_proxy("kerning_rtl", _core.set_kerning_rtl_pair))

    def _identity_key(self) -> tuple[Any, ...]:
        return (self._font._handle, self._id)

    def __repr__(self) -> str:
        d = self._data()
        loc = _format_repr_location(d.get("location"))
        return f'<Station "{_format_repr_name(d.get("name"))}" id="{self.id}"{" " + loc if loc else ""}>'


class Instance(_HandleProxy):
    def __init__(self, font: Font, instance_id: str) -> None:
        self._font, self._id = font, instance_id

    def _data(self) -> dict[str, Any]:
        for inst in self._font._summary()["instances"]:
            if inst.get("id") == self._id:
                return inst
        raise KeyError(f"Instance '{self._id}' not found")

    id = property(lambda self: self._id)
    name = _dict_prop("name")
    location = _dict_prop("location")

    def _identity_key(self) -> tuple[Any, ...]:
        return (self._font._handle, self._id)

    def __repr__(self) -> str:
        d = self._data()
        loc = _format_repr_location(d.get("location"))
        return f'<Instance "{_format_repr_name(d.get("name"))}"{" " + loc if loc else ""}>'


class Node(_HandleProxy):
    def __init__(self, font: Font, glyph_name: str, drawing_id: str, shape_index: int, node_index: int) -> None:
        self._font, self._glyph_name, self._drawing_id, self._shape_index, self._node_index = (
            font, glyph_name, drawing_id, shape_index, node_index
        )

    def _data(self) -> dict[str, Any]:
        return self._font._drawing_json(self._glyph_name, self._drawing_id)["shapes"][self._shape_index]["nodes"][self._node_index]
    def _set_pos(self, x: float, y: float) -> None:
        _core.set_node_position(
            self._font._handle, self._glyph_name, self._drawing_id, self._shape_index, self._node_index, float(x), float(y)
        )

    id = _data_prop("id")
    x = property(lambda self: float(self._data()["x"]), lambda self, v: self._set_pos(v, self.y))
    y = property(lambda self: float(self._data()["y"]), lambda self, v: self._set_pos(self.x, v))
    nodetype = _data_prop("nodetype", str)
    smooth = _data_prop("smooth", bool, False)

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
        _core.set_node_pen_points_json(
            self._font._handle,
            self._glyph_name,
            self._drawing_id,
            self._shape_index,
            self._node_index,
            payload,
        )

    @property
    def penPoints(self) -> list[PenPoint]:
        return [PenPoint(self, i) for i in range(len(self._raw_pen_points()))]

    @property
    def penPoint(self) -> PenPoint | None:
        """The pen point sitting directly on this node (`t == 1.0` on its incoming segment), if any."""
        for i, spec in enumerate(self._raw_pen_points()):
            if abs(float(spec.get("t", 0.0)) - 1.0) < 1e-5:
                return PenPoint(self, i)
        return None

    def addPenPoint(
        self,
        options: dict[str, Any] | None = None,
        *,
        t: float | None = None,
        width: float | None = None,
        height: float | None = None,
        angle: float | None = None,
        position: float | None = None,
        progIn: float | None = None,
        progOut: float | None = None,
    ) -> PenPoint:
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
        idx = index_or_pp._index if isinstance(index_or_pp, PenPoint) else int(index_or_pp)
        specs = self._raw_pen_points()
        if 0 <= idx < len(specs):
            specs.pop(idx)
            self._write_pen_points(specs)

    def clearPenPoints(self) -> None:
        if self._raw_pen_points():
            self._write_pen_points([])

    def _identity_key(self) -> tuple[Any, ...]:
        return (self._font._handle, self._glyph_name, self._drawing_id, self._shape_index, self._node_index)

    def __repr__(self) -> str:
        d = self._data()
        smooth = " smooth" if d.get("smooth", False) else ""
        return f"<Node ({_format_repr_number(d['x'])}, {_format_repr_number(d['y'])}) {d['nodetype']}{smooth}>"


class PenPoint:
    """Glyphs 4 pen point attached to a `Node` (`node.penPoint` / `node.penPoints`)."""

    def __init__(self, node: Node, index: int) -> None:
        self._node = node
        self._index = index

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
        r = self._read()
        return float(r["t"]) if r is not None else 0.0

    @t.setter
    def t(self, value: float) -> None:
        self._update(t=value)

    @property
    def width(self) -> float | None:
        r = self._read()
        return float(r["width"]) if r is not None and "width" in r else None

    @width.setter
    def width(self, value: float | None) -> None:
        self._update(width=value)

    @property
    def height(self) -> float | None:
        r = self._read()
        return float(r["height"]) if r is not None and "height" in r else None

    @height.setter
    def height(self, value: float | None) -> None:
        self._update(height=value)

    @property
    def angle(self) -> float:
        r = self._read()
        return float(r["angle"]) if r is not None and "angle" in r else 0.0

    @angle.setter
    def angle(self, value: float | None) -> None:
        self._update(angle=value)

    @property
    def position(self) -> float | None:
        r = self._read()
        return float(r["strokePos"]) if r is not None and "strokePos" in r else None

    @position.setter
    def position(self, value: float | None) -> None:
        self._update(position=value)

    @property
    def progIn(self) -> float:
        r = self._read()
        return float(r["progIn"]) if r is not None and "progIn" in r else 1.0

    @progIn.setter
    def progIn(self, value: float | None) -> None:
        self._update(progIn=value)

    @property
    def progOut(self) -> float:
        r = self._read()
        return float(r["progOut"]) if r is not None and "progOut" in r else 1.0

    @progOut.setter
    def progOut(self, value: float | None) -> None:
        self._update(progOut=value)

    def set(self, options: dict[str, Any] | None = None, **kwargs: Any) -> None:
        merged = dict(options or {})
        merged.update(kwargs)
        self._update(**merged)

    def remove(self) -> None:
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
    """Live Glyphs 3 stroke settings on a Path (`path.stroke`)."""

    def __init__(self, path: Path) -> None:
        self._path = path

    def _attr(self) -> dict[str, Any]:
        fs = self._path._data().get("format_specific") or {}
        attr = fs.get(_GLYPHS_ATTR_KEY)
        return attr if isinstance(attr, dict) else {}

    def _apply(self, patch: dict[str, Any] | None) -> None:
        _core.set_path_stroke_json(
            self._path._font._handle,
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
        raw = self._attr().get("strokePos")
        if isinstance(raw, (int, float)) and not isinstance(raw, bool):
            return float(raw)
        return 0.5

    @position.setter
    def position(self, value: float) -> None:
        self._apply({"strokePos": float(value)})

    @property
    def capStart(self) -> str:
        return _cap_code_to_name(self._attr().get("lineCapStart", 0))

    @capStart.setter
    def capStart(self, value: str | int) -> None:
        self._apply({"lineCapStart": _cap_name_to_code(value)})

    @property
    def capEnd(self) -> str:
        return _cap_code_to_name(self._attr().get("lineCapEnd", 0))

    @capEnd.setter
    def capEnd(self, value: str | int) -> None:
        self._apply({"lineCapEnd": _cap_name_to_code(value)})

    @property
    def join(self) -> str:
        return _join_code_to_name(self._attr().get("lineJoin", 0))

    @join.setter
    def join(self, value: str | int) -> None:
        self._apply({"lineJoin": _join_name_to_code(value)})

    def set(self, options: dict[str, Any] | None = None, **kwargs: Any) -> None:
        if options is None and not kwargs:
            self._apply(None)
            return
        merged = dict(options or {})
        merged.update(kwargs)
        self._apply(_stroke_options_to_patch(merged))

    def clear(self) -> None:
        self._apply(None)

    def expand(self, removeOverlaps: bool = False) -> list[Path]:
        count = _core.expand_path_stroke(
            self._path._font._handle,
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


class PathBoolean:
    """Non-destructive FIP001 boolean settings on a Path (`path.boolean`)."""

    def __init__(self, path: Path) -> None:
        self._path = path

    @property
    def isSubtraction(self) -> bool:
        fs = self._path._data().get("format_specific") or {}
        if fs.get(_FIP001_BOOLEAN_KEY) == "subtraction":
            return True
        attr = fs.get(_GLYPHS_ATTR_KEY)
        return isinstance(attr, dict) and attr.get(_FIP001_BOOLEAN_KEY) == "subtraction"

    @isSubtraction.setter
    def isSubtraction(self, value: bool) -> None:
        _core.set_path_is_subtraction(
            self._path._font._handle,
            self._path._glyph_name,
            self._path._drawing_id,
            self._path._shape_index,
            bool(value),
        )

    @property
    def operation(self) -> str | None:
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
        self.isSubtraction = False

    def __bool__(self) -> bool:
        return self.operation is not None

    def __repr__(self) -> str:
        return f"<PathBoolean operation={self.operation!r}>"


class Path(_ShapeProxy):
    closed = _data_prop("closed", bool, True)

    @property
    def boolean(self) -> PathBoolean:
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
        return _DeletableSequence(
            lambda: [
                Node(self._font, self._glyph_name, self._drawing_id, self._shape_index, i)
                for i in range(len(self._data().get("nodes") or []))
            ],
            self.removeNode,
        )
    def __len__(self) -> int: return len(self._data().get("nodes") or [])
    def __iter__(self) -> Iterator[Node]: return iter(self.nodes)
    def __getitem__(self, index: int | slice) -> Any: return self.nodes[index]
    def __contains__(self, value: object) -> bool: return value in self.nodes
    def insertNode(self, index: int, x: float, y: float, nodetype: str = "Line", smooth: bool = False) -> Node:
        _core.insert_node(
            self._font._handle, self._glyph_name, self._drawing_id, self._shape_index,
            int(index), float(x), float(y), nodetype, bool(smooth),
        )
        return Node(self._font, self._glyph_name, self._drawing_id, self._shape_index, int(index))
    def removeNode(self, index: int) -> None:
        _core.remove_node(self._font._handle, self._glyph_name, self._drawing_id, self._shape_index, int(index))

    def __repr__(self) -> str:
        d = self._data()
        return f"<Path {'closed' if d.get('closed', True) else 'open'} {len(d.get('nodes') or [])} nodes>"


class Component(_ShapeProxy):
    reference = property(
        lambda self: str(self._data()["reference"]),
        lambda self, v: _core.set_component_reference(
            self._font._handle, self._glyph_name, self._drawing_id, self._shape_index, str(v)
        ),
    )
    transform = property(
        lambda self: _TransformProxy(self._font, self._glyph_name, self._drawing_id, self._shape_index)
    )
    automaticAlignment = property(
        lambda self: bool(_core.get_component_automatic_alignment(
            self._font._handle, self._glyph_name, self._drawing_id, self._shape_index
        )),
        lambda self, v: _core.set_component_automatic_alignment(
            self._font._handle, self._glyph_name, self._drawing_id, self._shape_index, bool(v)
        ),
    )

    def __repr__(self) -> str:
        t = self.transform
        parts = [f'"{self.reference}"']
        tr, sc, sk = t.translation, t.scale, t.skew
        translate = f"({_format_repr_number(tr[0])}, {_format_repr_number(tr[1])})"
        if translate != "(0, 0)": parts.append(f"translate={translate}")
        rotate = _format_repr_degrees(t.rotation)
        if rotate != "0°": parts.append(f"rotate={rotate}")
        scale = f"({_format_repr_number(sc[0])}, {_format_repr_number(sc[1])})"
        if scale != "(1, 1)": parts.append(f"scale={scale}")
        skew = f"({_format_repr_degrees(sk[0])}, {_format_repr_degrees(sk[1])})"
        if skew != "(0°, 0°)": parts.append(f"skew={skew}")
        return f"<Component {' '.join(parts)}>"


class Shape(_ShapeProxy):
    def isPath(self) -> bool: return "nodes" in self._data()
    def isComponent(self) -> bool: return "reference" in self._data()

    def asPath(self) -> Path:
        if not self.isPath(): raise TypeError("Shape is not a Path")
        return Path(self._font, self._glyph_name, self._drawing_id, self._shape_index)

    def asComponent(self) -> Component:
        if not self.isComponent(): raise TypeError("Shape is not a Component")
        return Component(self._font, self._glyph_name, self._drawing_id, self._shape_index)

    def __repr__(self) -> str:
        if self.isComponent(): return f"<Shape:{self.asComponent()!r}>"
        if self.isPath(): return f"<Shape:{self.asPath()!r}>"
        return "<Shape>"


class Anchor(_HandleProxy):
    def __init__(self, font: Font, glyph_name: str, drawing_id: str, anchor_index: int) -> None:
        self._font, self._glyph_name, self._drawing_id, self._anchor_index = (
            font, glyph_name, drawing_id, anchor_index
        )

    def _data(self) -> dict[str, Any]:
        return self._font._drawing_json(self._glyph_name, self._drawing_id)["anchors"][self._anchor_index]
    def _update(self, x: float | None = None, y: float | None = None, name: str | None = None) -> None:
        _core.update_anchor(self._font._handle, self._glyph_name, self._drawing_id, self._anchor_index, x, y, name)

    id = _data_prop("id")
    name = property(lambda self: str(self._data().get("name", "")), lambda self, v: self._update(name=str(v)))
    x = property(lambda self: float(self._data()["x"]), lambda self, v: self._update(x=float(v)))
    y = property(lambda self: float(self._data()["y"]), lambda self, v: self._update(y=float(v)))

    def _identity_key(self) -> tuple[Any, ...]:
        return (self._font._handle, self._glyph_name, self._drawing_id, self._anchor_index)

    def __repr__(self) -> str:
        d = self._data()
        name = f' "{d["name"]}"' if d.get("name") else ""
        return f"<Anchor{name} ({_format_repr_number(d['x'])}, {_format_repr_number(d['y'])})>"


class Drawing(_HandleProxy):
    def __init__(self, font: Font, glyph_name: str, drawing_id: str) -> None:
        self._font, self._glyph_name, self._id = font, glyph_name, drawing_id

    def _data(self) -> dict[str, Any]:
        return self._font._drawing_json(self._glyph_name, self._id)

    id = property(lambda self: self._id)
    is_background = _data_prop("is_background", bool, False)
    background_drawing_id = _data_prop("background_layer_id")
    station = _dict_prop("master")
    def _set_location_coord(self, tag: str, coord: float) -> None:
        cur = dict(self._data().get("location") or {})
        cur[tag] = float(coord)
        self.location = cur

    location = property(
        lambda self: _AttrDictProxy(read_fn=lambda: self._data().get("location") or {}, write_fn=self._set_location_coord),
        lambda self, v: _core.set_drawing_location(self._font._handle, self._glyph_name, self._id, [(str(k), float(val)) for k, val in v.items()]),
    )
    width = property(
        lambda self: float(self._data()["width"]),
        lambda self, v: _core.set_drawing_width(self._font._handle, self._glyph_name, self._id, float(v)),
    )
    lsb = property(
        lambda self: float(_core.drawing_lsb(self._font._handle, self._glyph_name, self._id)),
        lambda self, v: _core.set_drawing_lsb(self._font._handle, self._glyph_name, self._id, float(v)),
    )
    rsb = property(
        lambda self: float(_core.drawing_rsb(self._font._handle, self._glyph_name, self._id)),
        lambda self, v: _core.set_drawing_rsb(self._font._handle, self._glyph_name, self._id, float(v)),
    )

    @property
    def shapes(self) -> _DeletableSequence[Shape]:
        return _DeletableSequence(
            lambda: [Shape(self._font, self._glyph_name, self._id, i) for i in range(len(self._data().get("shapes") or []))],
            self.removeShape,
        )

    @property
    def paths(self) -> Sequence[Path]:
        return _ReadOnlySequence([
            Path(self._font, self._glyph_name, self._id, i)
            for i, s in enumerate(self._data().get("shapes") or []) if "nodes" in s
        ])

    @property
    def components(self) -> Sequence[Component]:
        return _ReadOnlySequence([
            Component(self._font, self._glyph_name, self._id, i)
            for i, s in enumerate(self._data().get("shapes") or []) if "reference" in s
        ])

    @property
    def anchors(self) -> _DeletableSequence[Anchor]:
        return _DeletableSequence(
            lambda: [Anchor(self._font, self._glyph_name, self._id, i) for i in range(len(self._data().get("anchors") or []))],
            self.removeAnchor,
        )

    def isAutomaticAlignedDrawing(self) -> bool:
        return bool(_core.is_automatic_aligned_drawing(self._font._handle, self._glyph_name, self._id))
    def addPath(self, closed: bool = True) -> Path:
        _core.add_path(self._font._handle, self._glyph_name, self._id, bool(closed))
        return Path(self._font, self._glyph_name, self._id, len(self._data().get("shapes") or []) - 1)
    def expandStrokes(self, removeOverlaps: bool = False) -> None:
        _core.expand_drawing_strokes(
            self._font._handle, self._glyph_name, self._id, bool(removeOverlaps)
        )
    def addComponent(self, reference: str, *, automatic: bool = False) -> Component:
        _core.add_component(self._font._handle, self._glyph_name, self._id, str(reference), bool(automatic))
        return Component(self._font, self._glyph_name, self._id, len(self._data().get("shapes") or []) - 1)
    def removeShape(self, index: int) -> None:
        _core.remove_shape(self._font._handle, self._glyph_name, self._id, int(index))
    def addAnchor(self, x: float, y: float, name: str = "") -> Anchor:
        _core.add_anchor(self._font._handle, self._glyph_name, self._id, float(x), float(y), str(name))
        return Anchor(self._font, self._glyph_name, self._id, len(self._data().get("anchors") or []) - 1)
    def removeAnchor(self, index: int) -> None:
        _core.remove_anchor(self._font._handle, self._glyph_name, self._id, int(index))
    def toJSON(self) -> dict[str, Any]: return self._data()
    def toCompileJSON(self) -> dict[str, Any]:
        return json.loads(_core.to_compile_drawing_json(self._font._handle, self._glyph_name, self._id))

    def getStationId(self) -> str | None:
        master = self._data().get("master") or {}
        mid = master.get("master") if isinstance(master, dict) else None
        return mid if isinstance(mid, str) and mid else None

    def getStation(self) -> Station | None:
        sid = self.getStationId()
        return self._font.findStation(sid) if sid else None

    def _identity_key(self) -> tuple[Any, ...]:
        return (self._font._handle, self._glyph_name, self._id)

    def __repr__(self) -> str:
        d = self._data()
        return f'<Drawing width={_format_repr_number(d.get("width", 0))} station="{self.getStationId() or "none"}" shapes={len(d.get("shapes") or [])}>'


class FeatureVariationGlyph(_HandleProxy):
    def __init__(self, glyph: Glyph, family_id: str) -> None:
        self._glyph, self.id = glyph, family_id
    def setAxisRules(self, axis_rules: list[dict[str, Any]]) -> FeatureVariationGlyph:
        new_id = _core.set_feature_variation_axis_rules(
            self._glyph._font._handle, self._glyph.name, self.id, json.dumps(axis_rules)
        )
        return FeatureVariationGlyph(self._glyph, new_id)

    name = property(lambda self: self._glyph.name)
    drawings = property(lambda self: [e["drawing"] for e in self._glyph.getFeatureVariationDrawingEntries(self.id)])

    def _identity_key(self) -> tuple[Any, ...]:
        return (self._glyph._font._handle, self._glyph.name, self.id)

    def __repr__(self) -> str:
        return f'<FeatureVariationGlyph "{self.name}" {len(self.drawings)} drawings>'


class Glyph(_HandleProxy):
    def __init__(self, font: Font, name: str) -> None:
        self._font, self._name = font, name

    def _data(self) -> dict[str, Any]:
        g = self._font._glyph_json(self._name)
        if g is None:
            raise KeyError(f"Glyph '{self._name}' not found")
        return g

    name = property(lambda self: self._name)
    codepoints = property(lambda self: _CodepointsProxy(self._font, self._name))

    @property
    def drawings(self) -> Sequence[Drawing]:
        return _ReadOnlySequence([
            Drawing(self._font, self._name, str(d["id"]))
            for d in (self._data().get("layers") or []) if d.get("id")
        ])

    @property
    def anchors(self) -> Sequence[Anchor]:
        return _ReadOnlySequence([a for drawing in self.drawings for a in drawing.anchors])
    def findDrawingById(self, drawing_id: str) -> Drawing | None:
        for d in self._data().get("layers") or []:
            if d.get("id") == drawing_id:
                return Drawing(self._font, self._name, drawing_id)
        return None
    def findDrawingByStationId(self, station_id: str) -> Drawing | None:
        layers = [d for d in (self._data().get("layers") or []) if not d.get("is_background")]
        for d in layers:
            m = d.get("master") or {}
            if m.get("type") == "DefaultForMaster" and m.get("master") == station_id:
                return Drawing(self._font, self._name, str(d["id"]))
        for d in layers:
            if (d.get("master") or {}).get("master") == station_id:
                return Drawing(self._font, self._name, str(d["id"]))
        return None
    def addDrawing(self, width: float, station: dict[str, Any] | None = None, requestedDrawingId: str | None = None) -> Drawing:
        st = station or {"type": "FreeFloating"}
        did = _core.add_drawing(
            self._font._handle, self._name, float(width), str(st.get("type", "FreeFloating")), st.get("master"), requestedDrawingId
        )
        return Drawing(self._font, self._name, did)
    def addBackgroundDrawing(self, foreground: Drawing) -> Drawing:
        return Drawing(self._font, self._name, _core.add_background_drawing(self._font._handle, self._name, foreground.id))
    def removeDrawingById(self, drawing_id: str) -> None:
        _core.remove_drawing_by_id(self._font._handle, self._name, drawing_id)

    def calculateOutlineCompatibility(self) -> dict[str, Any]:
        return json.loads(_core.calculate_outline_compatibility(self._font._handle, self._name))
    def addFeatureVariation(self, axis_rules: list[dict[str, Any]]) -> FeatureVariationGlyph:
        return FeatureVariationGlyph(self, _core.add_feature_variation(self._font._handle, self._name, json.dumps(axis_rules)))
    def removeFeatureVariation(self, fv: FeatureVariationGlyph | str) -> None:
        _core.remove_feature_variation(self._font._handle, self._name, fv if isinstance(fv, str) else fv.id)
    def getFeatureVariationDrawingEntries(self, family_id: str | None = None) -> list[dict[str, Any]]:
        entries = []
        for d in self._data().get("layers") or []:
            if d.get("is_background"): continue
            attrs = (d.get("format_specific") or {}).get("com.schriftgestalt.Glyphs.attr")
            if isinstance(attrs, dict) and isinstance(attrs.get("axisRules"), list):
                fid = json.dumps(attrs["axisRules"], separators=(",", ":"))
                if family_id is None or fid == family_id:
                    entries.append({"familyId": fid, "drawing": Drawing(self._font, self._name, str(d["id"]))})
        return entries

    def _identity_key(self) -> tuple[Any, ...]:
        return (self._font._handle, self._name)

    def __repr__(self) -> str:
        cps = self.codepoints
        cp_text = ", ".join(f"U+{cp:04X}" for cp in cps) if cps else "none"
        return f'<Glyph "{self.name}" [{cp_text}] {len(self.drawings)} drawings>'


class _GlyphCollection(Sequence[Glyph]):
    def __init__(self, font: Font) -> None:
        self._font = font

    def _order(self) -> list[str]:
        return list(self._font._summary()["glyph_order"])
    def __len__(self) -> int: return len(self._order())
    def __getitem__(self, index: int | str | slice) -> Any:
        if isinstance(index, str):
            g = self._font.findGlyph(index)
            if g is None: raise KeyError(index)
            return g
        order = self._order()
        return [Glyph(self._font, n) for n in order[index]] if isinstance(index, slice) else Glyph(self._font, order[index])

    def __iter__(self) -> Iterator[Glyph]:
        for name in self._order(): yield Glyph(self._font, name)
    def __contains__(self, item: object) -> bool:
        if isinstance(item, str): return item in self._order()
        if isinstance(item, Glyph): return item._font._handle == self._font._handle and item._name in self._order()
        return False
    def get(self, name: str, default: Any = None) -> Any:
        g = self._font.findGlyph(str(name))
        return g if g is not None else default
    def __repr__(self) -> str: return repr(list(self))
    __str__ = __repr__


class Font(_HandleProxy):
    """Counterpunch Font handle backed directly by Rust `counterpunch-core`."""
    def __init__(self, _handle: int, *, _cloud_context: dict[str, Any] | None = None) -> None:
        self._handle = int(_handle)
        self._closed = False
        self._cloud_context = _cloud_context
        self._cache_rev: int = -1
        self._summary_cache: dict[str, Any] | None = None
        self._glyph_cache: OrderedDict[str, dict[str, Any] | None] = OrderedDict()

    @classmethod
    def open(cls, path: str | FsPath, *, automatics: bool, read_only: bool = False) -> Font:
        if not isinstance(automatics, bool):
            raise TypeError("automatics must be a bool (True or False)")
        return cls(_core.open_path(str(path), automatics, bool(read_only)))

    @classmethod
    def fromJSONString(cls, json_str: str, *, automatics: bool = True, read_only: bool = False) -> Font:
        return cls(_core.open_json(json_str, bool(automatics), bool(read_only)))

    from_json_string = fromJSONString

    @classmethod
    def from_cloud_snapshot(cls, documents: Iterable[tuple[str, bytes]], *, read_only: bool = False) -> Font:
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
        progress: bool | ProgressCallback | None = True,
    ) -> Font:
        if sync not in ("manual", "auto"):
            raise ValueError("sync must be 'manual' or 'auto'")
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
        progress: bool | ProgressCallback | None = True,
    ) -> str:
        """Seed this font to Counterpunch Cloud as a new asset and return its asset ID."""
        resolved_token = resolve_api_token(token)
        resolved_name = (name or "").strip()
        if not resolved_name:
            resolved_name = _format_repr_name(self._summary().get("names", {}).get("family_name"))
            if resolved_name == "unnamed":
                resolved_name = "Untitled"
        reporter = CloudProgressReporter("Seeding cloud font", progress)
        reporter.update("Preparing shards…", 0, 0)
        raw_shards = _core.export_cloud_seed_document_set(self._handle, bool(attach))
        shards = [(str(sid), bytes(buf)) for sid, buf in raw_shards]
        session, asset_id = seed_cloud_room(
            resolved_name,
            shards,
            token=resolved_token,
            api_url=api_url,
            reporter=reporter,
        )
        reporter.finish("Seeded", len(shards))
        if attach:
            self._cloud_context = {
                "session": session,
                "room_id": asset_id,
                "token": resolved_token,
                "api_url": api_url,
                "read_only": False,
                "sync": "manual",
            }
        return asset_id
    def _fetch_session_updates(self, session: Any, shard_ids: list[str]) -> list[tuple[str, bytes]]:
        return list(session.fetch_shard_updates(shard_ids)) if hasattr(session, "fetch_shard_updates") else list(session.fetch_pack_shards(shard_ids).items())
    def cloud_shard_ids(self) -> list[str]: return list(_core.cloud_shard_ids(self._handle))
    def apply_cloud_updates(self, updates: Iterable[tuple[str, bytes]]) -> None:
        _core.apply_cloud_remote_updates(self._handle, [(str(s), bytes(r)) for s, r in updates])
    def export_cloud_updates(self) -> list[tuple[str, bytes]]:
        return [(sid, bytes(raw)) for sid, raw in _core.export_cloud_push_updates(self._handle)]
    def commit_cloud_push(self) -> None: _core.commit_cloud_push(self._handle)
    def pull(self, shard_ids: Iterable[str] | None = None) -> list[str]:
        if not self._cloud_context or "session" not in self._cloud_context:
            raise RuntimeError("Font is not connected to a live cloud session")
        session = self._cloud_context["session"]
        discover_new = shard_ids is None
        if discover_new:
            target_ids = list(_core.cloud_shard_ids(self._handle))
            if "font-core" not in target_ids: target_ids.insert(0, "font-core")
        else:
            target_ids = list(shard_ids)
        if not target_ids: return []
        updates = self._fetch_session_updates(session, target_ids)
        fetched_sids: set[str] = {sid for sid, _ in updates}
        if discover_new and "font-core" in fetched_sids:
            core_raws = [raw for sid, raw in updates if sid == "font-core" and raw]
            discovered = json.loads(_core.discover_cloud_core_shards(core_raws)) if core_raws else {}
            active_layout_ids = list(dict.fromkeys(discovered.get("layout_shard_ids", [])))
            active_catalog_ids = {lid for lid in active_layout_ids if lid.startswith("catalog:")}
            layout_ids = [lid for lid in active_layout_ids if lid not in fetched_sids]
            glyph_ids = list(dict.fromkeys(discovered.get("glyph_shard_ids", [])))
            if layout_ids:
                extra = self._fetch_session_updates(session, layout_ids)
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
                glyph_ids = list(dict.fromkeys(glyph_ids + _core.discover_cloud_catalog_glyphs(catalog_docs)))
            missing = [sid for sid in glyph_ids if sid not in fetched_sids]
            if missing:
                extra = self._fetch_session_updates(session, missing)
                updates.extend(extra)
                fetched_sids.update(sid for sid, _ in extra)
        if updates: _core.apply_cloud_remote_updates(self._handle, updates)
        return sorted(fetched_sids)

    def push(self) -> dict[str, Any]:
        if not self._cloud_context or "session" not in self._cloud_context:
            raise RuntimeError("Font is not connected to a live cloud session")
        if self._cloud_context.get("read_only"):
            raise PermissionError("Cannot push changes from a read-only cloud font")
        session = self._cloud_context["session"]
        pushed: list[str] = []
        for shard_id, raw_update in _core.export_cloud_push_updates(self._handle):
            session.push_shard_update(shard_id, bytes(raw_update))
            _core.commit_cloud_push_shard(self._handle, shard_id)
            pushed.append(shard_id)
        _core.commit_cloud_push(self._handle)
        if pushed:
            remote_updates = self._fetch_session_updates(session, pushed)
            if remote_updates: _core.apply_cloud_remote_updates(self._handle, remote_updates)
        return {"pushed_shards": pushed}
    def copy(self, *, automatics: bool | None = None) -> Font: return Font(_core.copy_font(self._handle, automatics))
    def apply_delta(self, source: Font) -> dict[str, Any]: return json.loads(_core.apply_delta(self._handle, source._handle))
    def dirty_report(self) -> dict[str, Any]: return json.loads(_core.dirty_report_json(self._handle))

    def close(self) -> None:
        if not self._closed:
            _core.drop_font(self._handle)
            self._closed = True
            self._summary_cache = None
            self._glyph_cache.clear()
    def __enter__(self) -> Font: return self
    def __exit__(self, exc_type: Any, exc: Any, tb: Any) -> None: self.close()
    def __del__(self) -> None:
        try: self.close()
        except Exception: pass
    def save(self, path: str | FsPath | None = None) -> dict[str, Any] | None:
        raw = _core.save_font(self._handle, str(path) if path is not None else None)
        return json.loads(raw) if raw is not None else None
    def toJSONString(self) -> str: return _core.to_json_string(self._handle)

    def expandStrokes(self, remove_overlaps: bool = True) -> None:
        _core.expand_strokes(self._handle, bool(remove_overlaps))

    expand_strokes = expandStrokes

    def compile(
        self, *, subset: Iterable[str] | None = None, skip_features: bool = False,
        produce_varc_table: bool = False, feature_overlay: str | None = None,
        compile_filters: Iterable[Any] | None = None,
    ) -> bytes:
        subset_list = list(subset) if subset is not None else None
        if compile_filters:
            from counterpunch.compile_filters import run_compile_filters
            with self.copy() as filtered:
                run_compile_filters(filtered, list(compile_filters), subset=subset_list)
                return _core.compile_font(filtered._handle, subset_list, bool(skip_features), bool(produce_varc_table), feature_overlay)
        return _core.compile_font(self._handle, subset_list, bool(skip_features), bool(produce_varc_table), feature_overlay)

    def shape(
        self, text: str, *, location: dict[str, float] | None = None,
        features: Iterable[str] | None = None, subset: Iterable[str] | None = None, skip_features: bool = False,
    ) -> list[ShapedGlyph]:
        return shape_ttf_bytes(self.compile(subset=subset, skip_features=skip_features), text, location=location, features=features)

    def _sync_cache_rev(self) -> int:
        rev = _core.font_revision(self._handle)
        if rev != self._cache_rev:
            self._cache_rev, self._summary_cache = rev, None
            self._glyph_cache.clear()
        return rev

    def _summary(self) -> dict[str, Any]:
        self._sync_cache_rev()
        if self._summary_cache is None:
            self._summary_cache = json.loads(_core.font_summary_json(self._handle))
        return self._summary_cache
    def _glyph_json(self, glyph_name: str) -> dict[str, Any] | None:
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
    def _drawing_json(self, glyph_name: str, drawing_id: str) -> dict[str, Any]:
        g = self._glyph_json(glyph_name)
        if g is None: raise KeyError(f"Glyph '{glyph_name}' not found")
        for d in g.get("layers") or []:
            if d.get("id") == drawing_id: return d
        raise KeyError(f"Drawing '{drawing_id}' not found on glyph '{glyph_name}'")

    upm = property(lambda self: int(self._summary()["upm"]))
    names = property(lambda self: _FontNamesProxy(self))
    features = property(lambda self: _FeaturesProxy(self))
    axes = property(lambda self: _ReadOnlySequence([Axis(self, str(ax.get("tag") or ax.get("id"))) for ax in self._summary()["axes"]]))
    stations = property(lambda self: _ReadOnlySequence([Station(self, str(st["id"])) for st in self._summary()["stations"]]))
    instances = property(lambda self: _ReadOnlySequence([Instance(self, str(inst["id"])) for inst in self._summary()["instances"]]))
    glyphs = property(lambda self: _GlyphCollection(self))
    first_kern_groups = property(
        lambda self: dict(self._summary()["first_kern_groups"]),
        lambda self, v: _core.set_kern_groups(self._handle, True, json.dumps(v)),
    )
    second_kern_groups = property(
        lambda self: dict(self._summary()["second_kern_groups"]),
        lambda self, v: _core.set_kern_groups(self._handle, False, json.dumps(v)),
    )
    def findAxisByTag(self, tag: str) -> Axis | None:
        return Axis(self, tag) if any(ax.get("tag") == tag for ax in self._summary()["axes"]) else None
    def findStation(self, station_id: str) -> Station | None:
        return Station(self, station_id) if any(st.get("id") == station_id for st in self._summary()["stations"]) else None
    def findGlyph(self, name: str) -> Glyph | None:
        return Glyph(self, name) if self._glyph_json(name) is not None else None
    def findGlyphByCodepoint(self, codepoint: int) -> Glyph | None:
        name = _core.find_glyph_by_codepoint(self._handle, int(codepoint))
        return Glyph(self, name) if name is not None else None
    def addGlyph(self, name: str, category: str = "Base", *, codepoints: list[int] | None = None) -> Glyph:
        _core.add_glyph(self._handle, str(name), str(category), list(codepoints or []))
        return Glyph(self, str(name))
    def duplicateGlyph(self, glyph: Glyph, new_name: str) -> Glyph:
        _core.duplicate_glyph(self._handle, glyph.name, str(new_name))
        return Glyph(self, str(new_name))
    def renameGlyphs(self, rename_map: Iterable[tuple[str, str]] | dict[str, str]) -> None:
        pairs = [(str(k), str(v)) for k, v in rename_map.items()] if isinstance(rename_map, dict) else [(str(a), str(b)) for a, b in rename_map]
        _core.rename_glyphs(self._handle, pairs)
    def preflightDeleteGlyphs(self, names: Iterable[str]) -> dict[str, Any]:
        return json.loads(_core.preflight_delete_glyphs(self._handle, [str(n) for n in names]))
    def deleteGlyphs(self, names: Iterable[str]) -> int:
        return int(_core.delete_glyphs(self._handle, [str(n) for n in names]))
    def findDirectGlyphsUsingComponent(self, component_glyph_name: str) -> list[str]:
        return list(_core.find_direct_component_dependents(self._handle, str(component_glyph_name)))
    def collectComponentDependentGlyphs(self, seeds: Iterable[str]) -> set[str]:
        return set(_core.collect_component_dependent_glyphs(self._handle, [str(s) for s in seeds]))
    def preflightManualComponentConversion(self) -> dict[str, Any]:
        return json.loads(_core.preflight_manual_component_conversion(self._handle))
    def convertMatchingManualComponentsToAutomatic(self) -> dict[str, Any]:
        return json.loads(_core.convert_matching_manual_components_to_automatic(self._handle))
    def rebuildAutomaticCompositesForKerningGroupMembership(self, pair_side: str, glyph_names: Iterable[str]) -> set[str]:
        _ = pair_side
        names = [str(n) for n in glyph_names]
        if not names:
            return set()
        return set(_core.recompose_for_kerning_group_membership(self._handle, names))
    def getPluginSetting(self, plugin_id: str, setting_id: str) -> Any:
        raw = _core.get_plugin_setting(self._handle, str(plugin_id), str(setting_id))
        return json.loads(raw) if raw is not None else None
    def setPluginSetting(self, plugin_id: str, setting_id: str, value: Any) -> None:
        _core.set_plugin_setting(self._handle, str(plugin_id), str(setting_id), json.dumps(value))
    def analyzeOpenTypeCode(self, code: str) -> dict[str, bool]:
        return json.loads(_core.analyze_opentype_code_py(str(code)))
    def _identity_key(self) -> tuple[Any, ...]: return (self._handle,)

    def __repr__(self) -> str:
        s = self._summary()
        family_name = _format_repr_name((s.get("names") or {}).get("family_name"))
        station_count = len(s.get("stations") or [])
        info = f" {len(s.get('axes') or [])} axes, {station_count} stations" if station_count > 1 else ""
        return f'<Font "{family_name}" {len(s.get("glyph_order") or [])} glyphs{info}>'


def shape_ttf_bytes(
    ttf_bytes: bytes, text: str, *, location: dict[str, float] | None = None, features: Iterable[str] | None = None,
) -> list[ShapedGlyph]:
    """Shape `text` directly against compiled TTF/OTF bytes via pure-Rust `harfrust`."""
    raw = json.loads(_core.shape_ttf(
        bytes(ttf_bytes), str(text),
        [(str(k), float(v)) for k, v in (location or {}).items()],
        [str(f) for f in (features or ())],
    ))
    return [ShapedGlyph(**item) for item in raw]
