"""Handle-based Python Font Object Model backed directly by Rust `counterpunch._core`.

Every Python object (`Font`, `Glyph`, `Drawing`, `Path`, `Node`, `Component`,
`Anchor`, `Guide`, `Axis`, `Station`, `Instance`, `FeatureVariationGlyph`) holds
only an opaque integer `font_handle` + stable identifier; zero font geometry or
JSON copies are retained in Python memory.
"""

from __future__ import annotations

from collections.abc import Iterator, MutableMapping, MutableSequence, Sequence
from dataclasses import dataclass
import json
import math
from pathlib import Path as FsPath
from typing import Any, Callable, Iterable, Literal, TypeVar

T = TypeVar("T")

from counterpunch import _core
from counterpunch.cloud import fetch_cloud_room_documents, resolve_api_token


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
        if name.get("dflt"):
            return str(name["dflt"])
        if name.get("en"):
            return str(name["en"])
        for val in name.values():
            if val:
                return str(val)
    return "unnamed"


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
    if isinstance(key, tuple) and len(key) == 2:
        return f"{key[0]}:{key[1]}"
    return str(key)


class _ReadOnlySequence(Sequence[T]):
    """Read-only sequence view over a live collection (prevents silent detached-list mutations)."""

    def __init__(self, items: list[T]) -> None:
        self._items = tuple(items)

    def __len__(self) -> int:
        return len(self._items)

    def __getitem__(self, index: int | slice) -> Any:
        if isinstance(index, slice):
            return list(self._items[index])
        return self._items[index]

    def __iter__(self) -> Iterator[T]:
        return iter(self._items)

    def __contains__(self, value: object) -> bool:
        return value in self._items

    def __eq__(self, other: object) -> bool:
        if isinstance(other, _ReadOnlySequence):
            return self._items == other._items
        if isinstance(other, (list, tuple)):
            return list(self._items) == list(other)
        return NotImplemented

    def to_py(self) -> list[T]:
        return list(self._items)

    def __repr__(self) -> str:
        return repr(list(self._items))

    def __str__(self) -> str:
        return self.__repr__()


class _DeletableSequence(Sequence[T]):
    """Live sequence supporting `del seq[i]` and `seq.pop(i)` routed to Rust mutations."""

    def __init__(
        self,
        read_fn: Callable[[], list[T]],
        delete_fn: Callable[[int], None],
    ) -> None:
        self._read_fn = read_fn
        self._delete_fn = delete_fn

    def __len__(self) -> int:
        return len(self._read_fn())

    def __getitem__(self, index: int | slice) -> Any:
        items = self._read_fn()
        if isinstance(index, slice):
            return items[index]
        return items[index]

    def __iter__(self) -> Iterator[T]:
        return iter(self._read_fn())

    def __contains__(self, value: object) -> bool:
        return value in self._read_fn()

    def __delitem__(self, index: int) -> None:
        items = self._read_fn()
        n = len(items)
        idx = index if index >= 0 else n + index
        if idx < 0 or idx >= n:
            raise IndexError(index)
        self._delete_fn(idx)

    def pop(self, index: int = -1) -> T:
        items = self._read_fn()
        n = len(items)
        idx = index if index >= 0 else n + index
        if idx < 0 or idx >= n:
            raise IndexError(index)
        item = items[idx]
        self._delete_fn(idx)
        return item

    def __eq__(self, other: object) -> bool:
        if isinstance(other, (_DeletableSequence, _ReadOnlySequence)):
            return list(self) == list(other)
        if isinstance(other, (list, tuple)):
            return list(self) == list(other)
        return NotImplemented

    def to_py(self) -> list[T]:
        return self._read_fn()

    def __repr__(self) -> str:
        return repr(self._read_fn())

    def __str__(self) -> str:
        return self.__repr__()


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
        _core.set_glyph_codepoints(
            self._font._handle, self._glyph_name, [int(cp) for cp in cps]
        )

    def __len__(self) -> int:
        return len(self._read())

    def __getitem__(self, index: int | slice) -> Any:
        return self._read()[index]

    def __setitem__(self, index: int | slice, value: Any) -> None:
        cps = self._read()
        if isinstance(index, slice):
            cps[index] = [int(v) for v in value]
        else:
            cps[index] = int(value)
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

    def __str__(self) -> str:
        return self.__repr__()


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

    def to_py(self) -> dict[str, Any]:
        return self.as_dict()

    def __getitem__(self, key: Any) -> Any:
        k = self._norm(key)
        data = self._read_fn()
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
            return
        self[name] = value

    def __delattr__(self, name: str) -> None:
        if name.startswith("_"):
            object.__delattr__(self, name)
            return
        del self[name]

    def __or__(self, other: Any) -> dict[str, Any]:
        if isinstance(other, (dict, MutableMapping)):
            out = self.as_dict()
            out.update(other)
            return out
        return NotImplemented

    def __ror__(self, other: Any) -> dict[str, Any]:
        if isinstance(other, (dict, MutableMapping)):
            out = dict(other)
            out.update(self.as_dict())
            return out
        return NotImplemented

    def __repr__(self) -> str:
        return repr(self.as_dict())

    def __str__(self) -> str:
        return self.__repr__()


class _FontNamesProxy:
    def __init__(self, font: Font) -> None:
        self._font = font

    @staticmethod
    def _canonical_field(field: str) -> str:
        if field == "style_name":
            return "typographic_subfamily"
        return field

    def _field_proxy(self, field: str) -> _AttrDictProxy:
        canonical = self._canonical_field(field)
        return _AttrDictProxy(
            read_fn=lambda: self._font._summary()["names"].get(canonical) or {},
            write_fn=lambda lang, val: _core.set_font_name(
                self._font._handle, canonical, lang, str(val)
            ),
        )

    def __getattr__(self, name: str) -> _AttrDictProxy:
        if name.startswith("_"):
            raise AttributeError(name)
        return self._field_proxy(name)

    def __getitem__(self, key: str) -> _AttrDictProxy:
        return self._field_proxy(str(key))

    def __contains__(self, key: object) -> bool:
        if key == "style_name":
            return "typographic_subfamily" in self.as_dict()
        return key in self.as_dict()

    def __iter__(self) -> Iterator[str]:
        return iter(self.as_dict())

    def as_dict(self) -> dict[str, Any]:
        return dict(self._font._summary()["names"])

    def to_py(self) -> dict[str, Any]:
        return self.as_dict()

    def __repr__(self) -> str:
        return repr(self.as_dict())

    def __str__(self) -> str:
        return self.__repr__()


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

    def __str__(self) -> str:
        return self.__repr__()


class _TransformProxy:
    def __init__(
        self,
        font: Font,
        glyph_name: str,
        drawing_id: str,
        shape_index: int,
    ) -> None:
        self._font = font
        self._glyph_name = glyph_name
        self._drawing_id = drawing_id
        self._shape_index = shape_index

    def _data(self) -> dict[str, Any]:
        d = self._font._drawing_json(self._glyph_name, self._drawing_id)
        return d["shapes"][self._shape_index].get("transform") or {}

    @property
    def translation(self) -> list[float]:
        t = self._data().get("translation")
        return [float(t[0]), float(t[1])] if t else [0.0, 0.0]

    @translation.setter
    def translation(self, value: Sequence[float]) -> None:
        _core.set_component_transform(
            self._font._handle,
            self._glyph_name,
            self._drawing_id,
            self._shape_index,
            translation=(float(value[0]), float(value[1])),
        )

    @property
    def scale(self) -> list[float]:
        s = self._data().get("scale")
        return [float(s[0]), float(s[1])] if s else [1.0, 1.0]

    @scale.setter
    def scale(self, value: Sequence[float]) -> None:
        _core.set_component_transform(
            self._font._handle,
            self._glyph_name,
            self._drawing_id,
            self._shape_index,
            scale=(float(value[0]), float(value[1])),
        )

    @property
    def rotation(self) -> float:
        return float(self._data().get("rotation", 0.0))

    @rotation.setter
    def rotation(self, value: float) -> None:
        _core.set_component_transform(
            self._font._handle,
            self._glyph_name,
            self._drawing_id,
            self._shape_index,
            rotation=float(value),
        )

    @property
    def skew(self) -> list[float]:
        sk = self._data().get("skew")
        return [float(sk[0]), float(sk[1])] if sk else [0.0, 0.0]

    @skew.setter
    def skew(self, value: Sequence[float]) -> None:
        _core.set_component_transform(
            self._font._handle,
            self._glyph_name,
            self._drawing_id,
            self._shape_index,
            skew=(float(value[0]), float(value[1])),
        )

    def as_dict(self) -> dict[str, Any]:
        return {
            "translation": self.translation,
            "scale": self.scale,
            "rotation": self.rotation,
            "skew": self.skew,
        }

    def to_py(self) -> dict[str, Any]:
        return self.as_dict()

    def __repr__(self) -> str:
        return repr(self.as_dict())

    def __str__(self) -> str:
        return self.__repr__()


class Axis:
    def __init__(self, font: Font, axis_tag: str) -> None:
        self._font = font
        self._tag = axis_tag

    def _data(self) -> dict[str, Any]:
        for ax in self._font._summary()["axes"]:
            if ax.get("tag") == self._tag or ax.get("id") == self._tag:
                return ax
        raise KeyError(f"Axis '{self._tag}' not found")

    @property
    def id(self) -> str:
        return str(self._data().get("id") or self._tag)

    @property
    def tag(self) -> str:
        return str(self._data()["tag"])

    @property
    def name(self) -> _AttrDictProxy:
        return _AttrDictProxy(read_fn=lambda: self._data().get("name") or {})

    @property
    def min(self) -> float:
        return float(self._data()["min"])

    @property
    def default(self) -> float:
        return float(self._data()["default"])

    @property
    def max(self) -> float:
        return float(self._data()["max"])

    def __eq__(self, other: object) -> bool:
        return isinstance(other, Axis) and self._font._handle == other._font._handle and self._tag == other._tag

    def __hash__(self) -> int:
        return hash(("Axis", self._font._handle, self._tag))

    def __repr__(self) -> str:
        d = self._data()
        lo = _format_repr_number(d["min"]) if d.get("min") is not None else "?"
        df = _format_repr_number(d["default"]) if d.get("default") is not None else "?"
        hi = _format_repr_number(d["max"]) if d.get("max") is not None else "?"
        return f'<Axis "{_format_repr_name(d.get("name"))}" tag="{self.tag}" {lo}-{df}-{hi}>'

    def __str__(self) -> str:
        return self.__repr__()


class Guide:
    def __init__(self, data: dict[str, Any]) -> None:
        self._data = data

    @property
    def id(self) -> str | None:
        return self._data.get("id")

    @property
    def name(self) -> str | None:
        return self._data.get("name")

    @property
    def pos(self) -> Any:
        return self._data.get("pos")

    def __eq__(self, other: object) -> bool:
        if not isinstance(other, Guide):
            return False
        if self.id and other.id:
            return self.id == other.id
        return self._data == other._data

    def __hash__(self) -> int:
        if self.id:
            return hash(("Guide", self.id))
        return hash(("Guide", json.dumps(self._data, sort_keys=True)))

    def __repr__(self) -> str:
        name = f' "{self.name}"' if self.name else ""
        pos = self.pos or {}
        if isinstance(pos, dict):
            x = pos.get("x", 0)
            y = pos.get("y", 0)
            angle = pos.get("angle", 0)
        else:
            x, y, angle = 0, 0, 0
        angle_str = _format_repr_number(angle)
        angle_text = f" angle={angle_str}°" if angle_str != "0" else ""
        return f"<Guide{name} ({_format_repr_number(x)}, {_format_repr_number(y)}){angle_text}>"

    def __str__(self) -> str:
        return self.__repr__()


class Station:
    def __init__(self, font: Font, station_id: str) -> None:
        self._font = font
        self._id = station_id

    def _data(self) -> dict[str, Any]:
        for st in self._font._summary()["stations"]:
            if st.get("id") == self._id:
                return st
        raise KeyError(f"Station '{self._id}' not found")

    @property
    def id(self) -> str:
        return self._id

    @property
    def name(self) -> _AttrDictProxy:
        return _AttrDictProxy(read_fn=lambda: self._data().get("name") or {})

    @property
    def location(self) -> _AttrDictProxy:
        return _AttrDictProxy(read_fn=lambda: self._data().get("location") or {})

    @property
    def metrics(self) -> _AttrDictProxy:
        return _AttrDictProxy(
            read_fn=lambda: self._data().get("metrics") or {},
            write_fn=lambda k, v: _core.set_station_metric(
                self._font._handle, self._id, k, int(round(float(v)))
            ),
        )

    @property
    def guides(self) -> Sequence[Guide]:
        return _ReadOnlySequence([Guide(g) for g in (self._data().get("guides") or [])])

    @property
    def kerning(self) -> _AttrDictProxy:
        return _AttrDictProxy(
            read_fn=lambda: self._data().get("kerning") or {},
            write_fn=lambda k, v: _core.set_kerning_pair(
                self._font._handle, self._id, k, int(round(float(v)))
            ),
            delete_fn=lambda k: _core.set_kerning_pair(
                self._font._handle, self._id, k, None
            ),
            normalize_key=_normalize_kerning_key,
        )

    @property
    def kerning_rtl(self) -> _AttrDictProxy:
        return _AttrDictProxy(
            read_fn=lambda: self._data().get("kerning_rtl") or {},
            write_fn=lambda k, v: _core.set_kerning_rtl_pair(
                self._font._handle, self._id, k, int(round(float(v)))
            ),
            delete_fn=lambda k: _core.set_kerning_rtl_pair(
                self._font._handle, self._id, k, None
            ),
            normalize_key=_normalize_kerning_key,
        )

    def __eq__(self, other: object) -> bool:
        return isinstance(other, Station) and self._font._handle == other._font._handle and self._id == other._id

    def __hash__(self) -> int:
        return hash(("Station", self._font._handle, self._id))

    def __repr__(self) -> str:
        d = self._data()
        loc = _format_repr_location(d.get("location"))
        loc_part = f" {loc}" if loc else ""
        return f'<Station "{_format_repr_name(d.get("name"))}" id="{self.id}"{loc_part}>'

    def __str__(self) -> str:
        return self.__repr__()


class Instance:
    def __init__(self, font: Font, instance_id: str) -> None:
        self._font = font
        self._id = instance_id

    def _data(self) -> dict[str, Any]:
        for inst in self._font._summary()["instances"]:
            if inst.get("id") == self._id:
                return inst
        raise KeyError(f"Instance '{self._id}' not found")

    @property
    def id(self) -> str:
        return self._id

    @property
    def name(self) -> _AttrDictProxy:
        return _AttrDictProxy(read_fn=lambda: self._data().get("name") or {})

    @property
    def location(self) -> _AttrDictProxy:
        return _AttrDictProxy(read_fn=lambda: self._data().get("location") or {})

    def __eq__(self, other: object) -> bool:
        return isinstance(other, Instance) and self._font._handle == other._font._handle and self._id == other._id

    def __hash__(self) -> int:
        return hash(("Instance", self._font._handle, self._id))

    def __repr__(self) -> str:
        d = self._data()
        loc = _format_repr_location(d.get("location"))
        loc_part = f" {loc}" if loc else ""
        return f'<Instance "{_format_repr_name(d.get("name"))}"{loc_part}>'

    def __str__(self) -> str:
        return self.__repr__()


class Node:
    def __init__(
        self, font: Font, glyph_name: str, drawing_id: str, shape_index: int, node_index: int
    ) -> None:
        self._font = font
        self._glyph_name = glyph_name
        self._drawing_id = drawing_id
        self._shape_index = shape_index
        self._node_index = node_index

    def _data(self) -> dict[str, Any]:
        d = self._font._drawing_json(self._glyph_name, self._drawing_id)
        return d["shapes"][self._shape_index]["nodes"][self._node_index]

    @property
    def id(self) -> str | None:
        return self._data().get("id")

    @property
    def x(self) -> float:
        return float(self._data()["x"])

    @x.setter
    def x(self, value: float) -> None:
        y = self.y
        _core.set_node_position(
            self._font._handle,
            self._glyph_name,
            self._drawing_id,
            self._shape_index,
            self._node_index,
            float(value),
            y,
        )

    @property
    def y(self) -> float:
        return float(self._data()["y"])

    @y.setter
    def y(self, value: float) -> None:
        x = self.x
        _core.set_node_position(
            self._font._handle,
            self._glyph_name,
            self._drawing_id,
            self._shape_index,
            self._node_index,
            x,
            float(value),
        )

    @property
    def nodetype(self) -> str:
        return str(self._data()["nodetype"])

    @property
    def smooth(self) -> bool:
        return bool(self._data().get("smooth", False))

    def __eq__(self, other: object) -> bool:
        return (
            isinstance(other, Node)
            and self._font._handle == other._font._handle
            and self._glyph_name == other._glyph_name
            and self._drawing_id == other._drawing_id
            and self._shape_index == other._shape_index
            and self._node_index == other._node_index
        )

    def __hash__(self) -> int:
        return hash(
            ("Node", self._font._handle, self._glyph_name, self._drawing_id, self._shape_index, self._node_index)
        )

    def __repr__(self) -> str:
        d = self._data()
        smooth = " smooth" if d.get("smooth", False) else ""
        return f"<Node ({_format_repr_number(d['x'])}, {_format_repr_number(d['y'])}) {d['nodetype']}{smooth}>"

    def __str__(self) -> str:
        return self.__repr__()


class Path:
    def __init__(self, font: Font, glyph_name: str, drawing_id: str, shape_index: int) -> None:
        self._font = font
        self._glyph_name = glyph_name
        self._drawing_id = drawing_id
        self._shape_index = shape_index

    def _data(self) -> dict[str, Any]:
        d = self._font._drawing_json(self._glyph_name, self._drawing_id)
        return d["shapes"][self._shape_index]

    @property
    def closed(self) -> bool:
        return bool(self._data().get("closed", True))

    @property
    def isSubtraction(self) -> bool:
        fs = self._data().get("format_specific") or {}
        return fs.get("fip001-boolean") == "subtraction"

    @isSubtraction.setter
    def isSubtraction(self, value: bool) -> None:
        _core.set_path_is_subtraction(
            self._font._handle,
            self._glyph_name,
            self._drawing_id,
            self._shape_index,
            bool(value),
        )

    @property
    def nodes(self) -> _DeletableSequence[Node]:
        def _read() -> list[Node]:
            count = len(self._data().get("nodes") or [])
            return [
                Node(self._font, self._glyph_name, self._drawing_id, self._shape_index, i)
                for i in range(count)
            ]

        return _DeletableSequence(_read, self.removeNode)

    def __len__(self) -> int:
        return len(self._data().get("nodes") or [])

    def __iter__(self) -> Iterator[Node]:
        return iter(self.nodes)

    def __getitem__(self, index: int | slice) -> Any:
        return self.nodes[index]

    def __contains__(self, value: object) -> bool:
        return value in self.nodes

    def __eq__(self, other: object) -> bool:
        return (
            isinstance(other, Path)
            and self._font._handle == other._font._handle
            and self._glyph_name == other._glyph_name
            and self._drawing_id == other._drawing_id
            and self._shape_index == other._shape_index
        )

    def __hash__(self) -> int:
        return hash(("Path", self._font._handle, self._glyph_name, self._drawing_id, self._shape_index))

    def insertNode(
        self, index: int, x: float, y: float, nodetype: str = "Line", smooth: bool = False
    ) -> Node:
        _core.insert_node(
            self._font._handle,
            self._glyph_name,
            self._drawing_id,
            self._shape_index,
            int(index),
            float(x),
            float(y),
            nodetype,
            bool(smooth),
        )
        return Node(self._font, self._glyph_name, self._drawing_id, self._shape_index, int(index))

    def removeNode(self, index: int) -> None:
        _core.remove_node(
            self._font._handle,
            self._glyph_name,
            self._drawing_id,
            self._shape_index,
            int(index),
        )

    def __repr__(self) -> str:
        d = self._data()
        closed_str = "closed" if d.get("closed", True) else "open"
        node_count = len(d.get("nodes") or [])
        return f"<Path {closed_str} {node_count} nodes>"

    def __str__(self) -> str:
        return self.__repr__()


class Component:
    def __init__(self, font: Font, glyph_name: str, drawing_id: str, shape_index: int) -> None:
        self._font = font
        self._glyph_name = glyph_name
        self._drawing_id = drawing_id
        self._shape_index = shape_index

    def _data(self) -> dict[str, Any]:
        d = self._font._drawing_json(self._glyph_name, self._drawing_id)
        return d["shapes"][self._shape_index]

    @property
    def reference(self) -> str:
        return str(self._data()["reference"])

    @reference.setter
    def reference(self, value: str) -> None:
        _core.set_component_reference(
            self._font._handle,
            self._glyph_name,
            self._drawing_id,
            self._shape_index,
            str(value),
        )

    @property
    def transform(self) -> _TransformProxy:
        return _TransformProxy(self._font, self._glyph_name, self._drawing_id, self._shape_index)

    @property
    def automaticAlignment(self) -> bool:
        return bool(
            _core.get_component_automatic_alignment(
                self._font._handle, self._glyph_name, self._drawing_id, self._shape_index
            )
        )

    @automaticAlignment.setter
    def automaticAlignment(self, value: bool) -> None:
        _core.set_component_automatic_alignment(
            self._font._handle,
            self._glyph_name,
            self._drawing_id,
            self._shape_index,
            bool(value),
        )

    def __eq__(self, other: object) -> bool:
        return (
            isinstance(other, Component)
            and self._font._handle == other._font._handle
            and self._glyph_name == other._glyph_name
            and self._drawing_id == other._drawing_id
            and self._shape_index == other._shape_index
        )

    def __hash__(self) -> int:
        return hash(("Component", self._font._handle, self._glyph_name, self._drawing_id, self._shape_index))

    def __repr__(self) -> str:
        t = self.transform
        parts = [f'"{self.reference}"']
        tr = t.translation
        translate = f"({_format_repr_number(tr[0])}, {_format_repr_number(tr[1])})"
        if translate != "(0, 0)":
            parts.append(f"translate={translate}")
        rotate = _format_repr_degrees(t.rotation)
        if rotate != "0°":
            parts.append(f"rotate={rotate}")
        sc = t.scale
        scale = f"({_format_repr_number(sc[0])}, {_format_repr_number(sc[1])})"
        if scale != "(1, 1)":
            parts.append(f"scale={scale}")
        sk = t.skew
        skew = f"({_format_repr_degrees(sk[0])}, {_format_repr_degrees(sk[1])})"
        if skew != "(0°, 0°)":
            parts.append(f"skew={skew}")
        return f"<Component {' '.join(parts)}>"

    def __str__(self) -> str:
        return self.__repr__()


class Shape:
    def __init__(self, font: Font, glyph_name: str, drawing_id: str, shape_index: int) -> None:
        self._font = font
        self._glyph_name = glyph_name
        self._drawing_id = drawing_id
        self._shape_index = shape_index

    def _data(self) -> dict[str, Any]:
        d = self._font._drawing_json(self._glyph_name, self._drawing_id)
        return d["shapes"][self._shape_index]

    def isPath(self) -> bool:
        return "nodes" in self._data()

    def isComponent(self) -> bool:
        return "reference" in self._data()

    def asPath(self) -> Path:
        if not self.isPath():
            raise TypeError("Shape is not a Path")
        return Path(self._font, self._glyph_name, self._drawing_id, self._shape_index)

    def asComponent(self) -> Component:
        if not self.isComponent():
            raise TypeError("Shape is not a Component")
        return Component(self._font, self._glyph_name, self._drawing_id, self._shape_index)

    def __eq__(self, other: object) -> bool:
        return (
            isinstance(other, Shape)
            and self._font._handle == other._font._handle
            and self._glyph_name == other._glyph_name
            and self._drawing_id == other._drawing_id
            and self._shape_index == other._shape_index
        )

    def __hash__(self) -> int:
        return hash(("Shape", self._font._handle, self._glyph_name, self._drawing_id, self._shape_index))

    def __repr__(self) -> str:
        if self.isComponent():
            return f"<Shape:{self.asComponent()!r}>"
        if self.isPath():
            return f"<Shape:{self.asPath()!r}>"
        return "<Shape>"

    def __str__(self) -> str:
        return self.__repr__()


class Anchor:
    def __init__(self, font: Font, glyph_name: str, drawing_id: str, anchor_index: int) -> None:
        self._font = font
        self._glyph_name = glyph_name
        self._drawing_id = drawing_id
        self._anchor_index = anchor_index

    def _data(self) -> dict[str, Any]:
        d = self._font._drawing_json(self._glyph_name, self._drawing_id)
        return d["anchors"][self._anchor_index]

    @property
    def id(self) -> str | None:
        return self._data().get("id")

    @property
    def name(self) -> str:
        return str(self._data().get("name", ""))

    @name.setter
    def name(self, value: str) -> None:
        _core.update_anchor(
            self._font._handle,
            self._glyph_name,
            self._drawing_id,
            self._anchor_index,
            None,
            None,
            str(value),
        )

    @property
    def x(self) -> float:
        return float(self._data()["x"])

    @x.setter
    def x(self, value: float) -> None:
        _core.update_anchor(
            self._font._handle,
            self._glyph_name,
            self._drawing_id,
            self._anchor_index,
            float(value),
            None,
            None,
        )

    @property
    def y(self) -> float:
        return float(self._data()["y"])

    @y.setter
    def y(self, value: float) -> None:
        _core.update_anchor(
            self._font._handle,
            self._glyph_name,
            self._drawing_id,
            self._anchor_index,
            None,
            float(value),
            None,
        )

    def __eq__(self, other: object) -> bool:
        return (
            isinstance(other, Anchor)
            and self._font._handle == other._font._handle
            and self._glyph_name == other._glyph_name
            and self._drawing_id == other._drawing_id
            and self._anchor_index == other._anchor_index
        )

    def __hash__(self) -> int:
        return hash(("Anchor", self._font._handle, self._glyph_name, self._drawing_id, self._anchor_index))

    def __repr__(self) -> str:
        d = self._data()
        name = f' "{d["name"]}"' if d.get("name") else ""
        return f"<Anchor{name} ({_format_repr_number(d['x'])}, {_format_repr_number(d['y'])})>"

    def __str__(self) -> str:
        return self.__repr__()


class Drawing:
    def __init__(self, font: Font, glyph_name: str, drawing_id: str) -> None:
        self._font = font
        self._glyph_name = glyph_name
        self._id = drawing_id

    def _data(self) -> dict[str, Any]:
        return self._font._drawing_json(self._glyph_name, self._id)

    @property
    def id(self) -> str:
        return self._id

    @property
    def is_background(self) -> bool:
        return bool(self._data().get("is_background", False))

    @property
    def background_drawing_id(self) -> str | None:
        return self._data().get("background_layer_id")

    @property
    def station(self) -> _AttrDictProxy:
        return _AttrDictProxy(read_fn=lambda: self._data().get("master") or {})

    @property
    def location(self) -> _AttrDictProxy:
        return _AttrDictProxy(
            read_fn=lambda: self._data().get("location") or {},
            write_fn=self._set_location_coord,
        )

    @location.setter
    def location(self, value: dict[str, float]) -> None:
        pairs = [(str(k), float(v)) for k, v in value.items()]
        _core.set_drawing_location(self._font._handle, self._glyph_name, self._id, pairs)

    def _set_location_coord(self, tag: str, coord: float) -> None:
        cur = dict(self._data().get("location") or {})
        cur[tag] = float(coord)
        self.location = cur

    @property
    def width(self) -> float:
        return float(self._data()["width"])

    @width.setter
    def width(self, value: float) -> None:
        _core.set_drawing_width(self._font._handle, self._glyph_name, self._id, float(value))

    @property
    def lsb(self) -> float:
        return float(_core.drawing_lsb(self._font._handle, self._glyph_name, self._id))

    @lsb.setter
    def lsb(self, value: float) -> None:
        _core.set_drawing_lsb(self._font._handle, self._glyph_name, self._id, float(value))

    @property
    def rsb(self) -> float:
        return float(_core.drawing_rsb(self._font._handle, self._glyph_name, self._id))

    @rsb.setter
    def rsb(self, value: float) -> None:
        _core.set_drawing_rsb(self._font._handle, self._glyph_name, self._id, float(value))

    @property
    def shapes(self) -> _DeletableSequence[Shape]:
        def _read() -> list[Shape]:
            count = len(self._data().get("shapes") or [])
            return [Shape(self._font, self._glyph_name, self._id, i) for i in range(count)]

        return _DeletableSequence(_read, self.removeShape)

    @property
    def paths(self) -> Sequence[Path]:
        raw = self._data().get("shapes") or []
        return _ReadOnlySequence(
            [
                Path(self._font, self._glyph_name, self._id, i)
                for i, s in enumerate(raw)
                if "nodes" in s
            ]
        )

    @property
    def components(self) -> Sequence[Component]:
        raw = self._data().get("shapes") or []
        return _ReadOnlySequence(
            [
                Component(self._font, self._glyph_name, self._id, i)
                for i, s in enumerate(raw)
                if "reference" in s
            ]
        )

    @property
    def anchors(self) -> _DeletableSequence[Anchor]:
        def _read() -> list[Anchor]:
            count = len(self._data().get("anchors") or [])
            return [Anchor(self._font, self._glyph_name, self._id, i) for i in range(count)]

        return _DeletableSequence(_read, self.removeAnchor)

    def isAutomaticAlignedDrawing(self) -> bool:
        return bool(
            _core.is_automatic_aligned_drawing(self._font._handle, self._glyph_name, self._id)
        )

    def addPath(self, closed: bool = True) -> Path:
        _core.add_path(self._font._handle, self._glyph_name, self._id, bool(closed))
        idx = len(self._data().get("shapes") or []) - 1
        return Path(self._font, self._glyph_name, self._id, idx)

    def addComponent(self, reference: str, *, automatic: bool = False) -> Component:
        _core.add_component(
            self._font._handle, self._glyph_name, self._id, str(reference), bool(automatic)
        )
        idx = len(self._data().get("shapes") or []) - 1
        return Component(self._font, self._glyph_name, self._id, idx)

    def removeShape(self, index: int) -> None:
        _core.remove_shape(self._font._handle, self._glyph_name, self._id, int(index))

    def addAnchor(self, x: float, y: float, name: str = "") -> Anchor:
        _core.add_anchor(
            self._font._handle, self._glyph_name, self._id, float(x), float(y), str(name)
        )
        idx = len(self._data().get("anchors") or []) - 1
        return Anchor(self._font, self._glyph_name, self._id, idx)

    def removeAnchor(self, index: int) -> None:
        _core.remove_anchor(self._font._handle, self._glyph_name, self._id, int(index))

    def toJSON(self) -> dict[str, Any]:
        return self._data()

    def toCompileJSON(self) -> dict[str, Any]:
        return json.loads(
            _core.to_compile_drawing_json(self._font._handle, self._glyph_name, self._id)
        )

    def getStationId(self) -> str | None:
        master = self._data().get("master") or {}
        if isinstance(master, dict):
            mid = master.get("master")
            if isinstance(mid, str) and mid:
                return mid
        return None

    def getStation(self) -> Station | None:
        sid = self.getStationId()
        return self._font.findStation(sid) if sid else None

    def __eq__(self, other: object) -> bool:
        return (
            isinstance(other, Drawing)
            and self._font._handle == other._font._handle
            and self._glyph_name == other._glyph_name
            and self._id == other._id
        )

    def __hash__(self) -> int:
        return hash(("Drawing", self._font._handle, self._glyph_name, self._id))

    def __repr__(self) -> str:
        d = self._data()
        station_id = self.getStationId() or "none"
        shapes_count = len(d.get("shapes") or [])
        width_str = _format_repr_number(d.get("width", 0))
        return f'<Drawing width={width_str} station="{station_id}" shapes={shapes_count}>'

    def __str__(self) -> str:
        return self.__repr__()


class FeatureVariationGlyph:
    def __init__(self, glyph: Glyph, family_id: str) -> None:
        self._glyph = glyph
        self.id = family_id

    def setAxisRules(self, axis_rules: list[dict[str, Any]]) -> FeatureVariationGlyph:
        new_id = _core.set_feature_variation_axis_rules(
            self._glyph._font._handle,
            self._glyph.name,
            self.id,
            json.dumps(axis_rules),
        )
        return FeatureVariationGlyph(self._glyph, new_id)

    @property
    def name(self) -> str:
        return self._glyph.name

    @property
    def drawings(self) -> list[Drawing]:
        return [
            e["drawing"]
            for e in self._glyph.getFeatureVariationDrawingEntries(self.id)
        ]

    def __eq__(self, other: object) -> bool:
        return (
            isinstance(other, FeatureVariationGlyph)
            and self._glyph == other._glyph
            and self.id == other.id
        )

    def __hash__(self) -> int:
        return hash(("FeatureVariationGlyph", self._glyph._font._handle, self._glyph.name, self.id))

    def __repr__(self) -> str:
        return f'<FeatureVariationGlyph "{self.name}" {len(self.drawings)} drawings>'

    def __str__(self) -> str:
        return self.__repr__()


class Glyph:
    def __init__(self, font: Font, name: str) -> None:
        self._font = font
        self._name = name

    def _data(self) -> dict[str, Any]:
        g = self._font._glyph_json(self._name)
        if g is None:
            raise KeyError(f"Glyph '{self._name}' not found")
        return g

    @property
    def name(self) -> str:
        return self._name

    @property
    def codepoints(self) -> _CodepointsProxy:
        return _CodepointsProxy(self._font, self._name)

    @property
    def drawings(self) -> Sequence[Drawing]:
        return _ReadOnlySequence(
            [
                Drawing(self._font, self._name, str(d["id"]))
                for d in (self._data().get("layers") or [])
                if d.get("id")
            ]
        )

    @property
    def anchors(self) -> Sequence[Anchor]:
        collected: list[Anchor] = []
        for drawing in self.drawings:
            collected.extend(list(drawing.anchors))
        return _ReadOnlySequence(collected)

    def findDrawingById(self, drawing_id: str) -> Drawing | None:
        for d in self._data().get("layers") or []:
            if d.get("id") == drawing_id:
                return Drawing(self._font, self._name, drawing_id)
        return None

    def findDrawingByStationId(self, station_id: str) -> Drawing | None:
        layers = self._data().get("layers") or []
        for d in layers:
            if d.get("is_background"):
                continue
            m = d.get("master") or {}
            if m.get("type") == "DefaultForMaster" and m.get("master") == station_id:
                return Drawing(self._font, self._name, str(d["id"]))
        for d in layers:
            if d.get("is_background"):
                continue
            m = d.get("master") or {}
            if m.get("master") == station_id:
                return Drawing(self._font, self._name, str(d["id"]))
        return None

    def addDrawing(
        self, width: float, station: dict[str, Any] | None = None, requestedDrawingId: str | None = None
    ) -> Drawing:
        st = station or {"type": "FreeFloating"}
        did = _core.add_drawing(
            self._font._handle,
            self._name,
            float(width),
            str(st.get("type", "FreeFloating")),
            st.get("master"),
            requestedDrawingId,
        )
        return Drawing(self._font, self._name, did)

    def addBackgroundDrawing(self, foreground: Drawing) -> Drawing:
        bg_id = _core.add_background_drawing(self._font._handle, self._name, foreground.id)
        return Drawing(self._font, self._name, bg_id)

    def removeDrawingById(self, drawing_id: str) -> None:
        _core.remove_drawing_by_id(self._font._handle, self._name, drawing_id)

    def calculateOutlineCompatibility(self) -> dict[str, Any]:
        return json.loads(_core.calculate_outline_compatibility(self._font._handle, self._name))

    def addFeatureVariation(self, axis_rules: list[dict[str, Any]]) -> FeatureVariationGlyph:
        fid = _core.add_feature_variation(
            self._font._handle, self._name, json.dumps(axis_rules)
        )
        return FeatureVariationGlyph(self, fid)

    def removeFeatureVariation(self, fv: FeatureVariationGlyph | str) -> None:
        fid = fv if isinstance(fv, str) else fv.id
        _core.remove_feature_variation(self._font._handle, self._name, fid)

    def getFeatureVariationDrawingEntries(
        self, family_id: str | None = None
    ) -> list[dict[str, Any]]:
        entries = []
        for d in self._data().get("layers") or []:
            if d.get("is_background"):
                continue
            attrs = (d.get("format_specific") or {}).get("com.schriftgestalt.Glyphs.attr")
            if isinstance(attrs, dict) and isinstance(attrs.get("axisRules"), list):
                fid = json.dumps(attrs["axisRules"], separators=(",", ":"))
                if family_id is None or fid == family_id:
                    entries.append(
                        {"familyId": fid, "drawing": Drawing(self._font, self._name, str(d["id"]))}
                    )
        return entries

    def __eq__(self, other: object) -> bool:
        return (
            isinstance(other, Glyph)
            and self._font._handle == other._font._handle
            and self._name == other._name
        )

    def __hash__(self) -> int:
        return hash(("Glyph", self._font._handle, self._name))

    def __repr__(self) -> str:
        cps = self.codepoints
        cp_text = ", ".join(f"U+{cp:04X}" for cp in cps) if cps else "none"
        return f'<Glyph "{self.name}" [{cp_text}] {len(self.drawings)} drawings>'

    def __str__(self) -> str:
        return self.__repr__()


class _GlyphCollection(Sequence[Glyph]):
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
        if isinstance(index, slice):
            return [Glyph(self._font, name) for name in order[index]]
        return Glyph(self._font, order[index])

    def __iter__(self) -> Iterator[Glyph]:
        for name in self._order():
            yield Glyph(self._font, name)

    def __contains__(self, item: object) -> bool:
        if isinstance(item, str):
            return item in self._order()
        if isinstance(item, Glyph):
            return item._font._handle == self._font._handle and item._name in self._order()
        return False

    def get(self, name: str, default: Any = None) -> Any:
        g = self._font.findGlyph(str(name))
        return g if g is not None else default

    def __repr__(self) -> str:
        return repr(list(self))

    def __str__(self) -> str:
        return self.__repr__()


class Font:
    """Counterpunch Font handle backed directly by Rust `counterpunch-core`."""

    def __init__(
        self,
        _handle: int,
        *,
        _cloud_context: dict[str, Any] | None = None,
    ) -> None:
        self._handle = int(_handle)
        self._closed = False
        self._cloud_context = _cloud_context
        self._cache_rev: int = -1
        self._summary_cache: dict[str, Any] | None = None
        self._glyph_cache: dict[str, dict[str, Any] | None] = {}

    # ── Constructors ─────────────────────────────────────────────────────────

    @classmethod
    def open(
        cls,
        path: str | FsPath,
        *,
        automatics: bool,
        read_only: bool = False,
    ) -> Font:
        """Open a local font file or package.

        `automatics` is required (no default) so callers explicitly choose
        between full cascading recomposition (`automatics=True`) and raw data
        access (`automatics=False`).
        """
        if not isinstance(automatics, bool):
            raise TypeError("automatics must be a bool (True or False)")
        handle = _core.open_path(str(path), automatics, bool(read_only))
        return cls(handle)

    @classmethod
    def fromJSONString(
        cls,
        json_str: str,
        *,
        automatics: bool = True,
        read_only: bool = False,
    ) -> Font:
        handle = _core.open_json(json_str, bool(automatics), bool(read_only))
        return cls(handle)

    from_json_string = fromJSONString

    @classmethod
    def from_cloud_snapshot(
        cls,
        documents: Iterable[tuple[str, bytes]],
        *,
        read_only: bool = False,
    ) -> Font:
        """Hydrate a Counterpunch cloud room `yrs` document set.

        Automatics are always enabled (mandatory) for cloud fonts.
        """
        doc_list = [(str(doc_id), bytes(raw)) for doc_id, raw in documents]
        handle = _core.open_cloud_document_set(doc_list, bool(read_only))
        return cls(handle)

    @classmethod
    def open_cloud(
        cls,
        room_id: str,
        *,
        token: str | None = None,
        api_url: str | None = None,
        read_only: bool = False,
        sync: Literal["manual", "auto"] = "manual",
    ) -> Font:
        """Fetch and hydrate a Counterpunch cloud font via a Website API token.

        Token is taken from `token=` or the `COUNTERPUNCH_TOKEN` env var.
        Automatics are always mandatory for cloud fonts.
        """
        if sync not in ("manual", "auto"):
            raise ValueError("sync must be 'manual' or 'auto'")
        resolved_token = resolve_api_token(token)
        session, docs = fetch_cloud_room_documents(
            room_id,
            token=resolved_token,
            api_url=api_url,
            read_only=bool(read_only),
        )
        handle = _core.open_cloud_document_set(docs, bool(read_only))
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

    # ── Cloud Sync (Pull / Push / Offline yrs Interop) ───────────────────────

    def cloud_shard_ids(self) -> list[str]:
        """Return all `yrs` shard IDs currently loaded for this cloud font."""
        return list(_core.cloud_shard_ids(self._handle))

    def apply_cloud_updates(self, updates: Iterable[tuple[str, bytes]]) -> None:
        """Apply incoming `(shard_id, yjs_v1_update_bytes)` pairs into this cloud font."""
        payload = [(str(sid), bytes(raw)) for sid, raw in updates]
        _core.apply_cloud_remote_updates(self._handle, payload)

    def export_cloud_updates(self) -> list[tuple[str, bytes]]:
        """Encode minimal incremental Yjs v1 updates for all pending local edits."""
        return [(sid, bytes(raw)) for sid, raw in _core.export_cloud_push_updates(self._handle)]

    def commit_cloud_push(self) -> None:
        """Mark pending local cloud edits as pushed (clears dirty state)."""
        _core.commit_cloud_push(self._handle)

    def pull(self, shard_ids: Iterable[str] | None = None) -> list[str]:
        """Pull latest remote updates from the cloud room and merge them in-place.

        Long-lived Python references (`Glyph`, `Drawing`, `Node`) immediately
        reflect the merged state on their next property read.
        """
        if not self._cloud_context or "session" not in self._cloud_context:
            raise RuntimeError("Font is not connected to a live cloud session")
        session = self._cloud_context["session"]
        discover_new = shard_ids is None
        if discover_new:
            known_ids = list(_core.cloud_shard_ids(self._handle))
            if "font-core" not in known_ids:
                known_ids.insert(0, "font-core")
            target_ids = known_ids
        else:
            target_ids = list(shard_ids)
        if not target_ids:
            return []

        if hasattr(session, "fetch_shard_updates"):
            updates: list[tuple[str, bytes]] = list(session.fetch_shard_updates(target_ids))
        else:
            updates = list(session.fetch_pack_shards(target_ids).items())

        fetched_sids: set[str] = {sid for sid, _ in updates}

        # CT-5 / CT-9 / CT-20: When pulling the whole room (`shard_ids is None`),
        # group all `font-core` updates (checkpoint + live DO tail frames) before
        # discovering any newly created remote `catalog:*`, `kerning:*`, `features`,
        # and `glyph:<uuid>` shards.
        if discover_new and "font-core" in fetched_sids:
            core_raws = [raw for sid, raw in updates if sid == "font-core" and raw]
            discovered = (
                json.loads(_core.discover_cloud_core_shards(core_raws)) if core_raws else {}
            )
            layout_ids: list[str] = [
                lid
                for lid in dict.fromkeys(discovered.get("layout_shard_ids", []))
                if lid not in fetched_sids
            ]
            glyph_ids: list[str] = list(dict.fromkeys(discovered.get("glyph_shard_ids", [])))

            if layout_ids:
                if hasattr(session, "fetch_shard_updates"):
                    extra_layout = list(session.fetch_shard_updates(layout_ids))
                else:
                    extra_layout = list(session.fetch_pack_shards(layout_ids).items())
                updates.extend(extra_layout)
                fetched_sids.update(sid for sid, _ in extra_layout)

            catalog_docs = [
                (sid, raw)
                for sid, raw in updates
                if sid.startswith("catalog:") and raw
            ]
            if catalog_docs:
                cat_glyphs = _core.discover_cloud_catalog_glyphs(catalog_docs)
                glyph_ids = list(dict.fromkeys(glyph_ids + cat_glyphs))

            missing_glyph_ids = [sid for sid in glyph_ids if sid not in fetched_sids]
            if missing_glyph_ids:
                if hasattr(session, "fetch_shard_updates"):
                    extra_glyphs = list(session.fetch_shard_updates(missing_glyph_ids))
                else:
                    extra_glyphs = list(session.fetch_pack_shards(missing_glyph_ids).items())
                updates.extend(extra_glyphs)
                fetched_sids.update(sid for sid, _ in extra_glyphs)

        if updates:
            _core.apply_cloud_remote_updates(self._handle, updates)
        return sorted(fetched_sids)

    def push(self) -> dict[str, Any]:
        """Encode minimal local Yjs v1 diffs against our pre-pull base, push them
        to the live Counterpunch collab room, and pull back any concurrent remote
        updates on the pushed shards so both sides converge via CRDT merge.
        """
        if not self._cloud_context or "session" not in self._cloud_context:
            raise RuntimeError("Font is not connected to a live cloud session")
        if self._cloud_context.get("read_only"):
            raise PermissionError("Cannot push changes from a read-only cloud font")
        session = self._cloud_context["session"]

        # 1. CT-13: Encode minimal incremental Yjs v1 diffs BEFORE pulling remote
        #    updates so only fields actually modified locally emit Yjs ops
        #    (pulling first would diff stale local values against remote values
        #    and clobber concurrent remote edits on sibling fields).
        updates = _core.export_cloud_push_updates(self._handle)
        pushed: list[str] = []
        for shard_id, raw_update in updates:
            session.push_shard_update(shard_id, bytes(raw_update))
            pushed.append(shard_id)

        # 2. Commit local delta only after the server accepted every shard
        _core.commit_cloud_push(self._handle)

        # 3. Pull latest remote state for pushed shards so our local handle
        #    immediately reflects the CRDT-merged state of local + concurrent remote edits.
        if pushed:
            if hasattr(session, "fetch_shard_updates"):
                remote_updates = list(session.fetch_shard_updates(pushed))
            else:
                remote_updates = list(session.fetch_pack_shards(pushed).items())
            if remote_updates:
                _core.apply_cloud_remote_updates(self._handle, remote_updates)
        return {"pushed_shards": pushed}

    # ── Lifecycle & O(1) Copy-on-Write Branching ─────────────────────────────

    def copy(self, *, automatics: bool | None = None) -> Font:
        """O(1) copy-on-write clone sharing the underlying Rust `Arc<FontLayer>`."""
        clone_handle = _core.copy_font(self._handle, automatics)
        return Font(clone_handle)

    def apply_delta(self, source: Font) -> dict[str, Any]:
        """Atomically promote all changes from a `copy()` branch onto this font."""
        return json.loads(_core.apply_delta(self._handle, source._handle))

    def dirty_report(self) -> dict[str, Any]:
        return json.loads(_core.dirty_report_json(self._handle))

    def close(self) -> None:
        if not self._closed:
            _core.drop_font(self._handle)
            self._closed = True
            self._summary_cache = None
            self._glyph_cache.clear()

    def __enter__(self) -> Font:
        return self

    def __exit__(self, exc_type: Any, exc: Any, tb: Any) -> None:
        self.close()

    def __del__(self) -> None:
        try:
            self.close()
        except Exception:
            pass

    # ── Save, Compile, Shape ─────────────────────────────────────────────────

    def save(self, path: str | FsPath | None = None) -> dict[str, Any] | None:
        """Save to `path` (full save) or in-place (sparse package save for `.ufo`/`.glyphspackage`)."""
        raw = _core.save_font(self._handle, str(path) if path is not None else None)
        return json.loads(raw) if raw is not None else None

    def toJSONString(self) -> str:
        return _core.to_json_string(self._handle)

    def compile(
        self,
        *,
        subset: Iterable[str] | None = None,
        skip_features: bool = False,
        produce_varc_table: bool = False,
        feature_overlay: str | None = None,
        compile_filters: Iterable[Any] | None = None,
    ) -> bytes:
        """Compile to binary TTF bytes via Counterpunch's production `fontc` pipeline."""
        subset_list = list(subset) if subset is not None else None
        if compile_filters:
            from counterpunch.compile_filters import run_compile_filters

            with self.copy() as filtered:
                run_compile_filters(filtered, list(compile_filters), subset=subset_list)
                return _core.compile_font(
                    filtered._handle,
                    subset_list,
                    bool(skip_features),
                    bool(produce_varc_table),
                    feature_overlay,
                )
        return _core.compile_font(
            self._handle,
            subset_list,
            bool(skip_features),
            bool(produce_varc_table),
            feature_overlay,
        )

    def shape(
        self,
        text: str,
        *,
        location: dict[str, float] | None = None,
        features: Iterable[str] | None = None,
        subset: Iterable[str] | None = None,
        skip_features: bool = False,
    ) -> list[ShapedGlyph]:
        """Compile and shape `text` using pure-Rust `harfrust`."""
        ttf = self.compile(subset=subset, skip_features=skip_features)
        return shape_ttf_bytes(ttf, text, location=location, features=features)

    # ── Internal Helpers ─────────────────────────────────────────────────────

    def _sync_cache_rev(self) -> int:
        rev = _core.font_revision(self._handle)
        if rev != self._cache_rev:
            self._cache_rev = rev
            self._summary_cache = None
            self._glyph_cache.clear()
        return rev

    def _summary(self) -> dict[str, Any]:
        self._sync_cache_rev()
        if self._summary_cache is None:
            self._summary_cache = json.loads(_core.font_summary_json(self._handle))
        return self._summary_cache

    def _glyph_json(self, glyph_name: str) -> dict[str, Any] | None:
        self._sync_cache_rev()
        if glyph_name not in self._glyph_cache:
            raw = _core.get_glyph_json(self._handle, glyph_name)
            self._glyph_cache[glyph_name] = json.loads(raw) if raw is not None else None
        return self._glyph_cache[glyph_name]

    def _drawing_json(self, glyph_name: str, drawing_id: str) -> dict[str, Any]:
        g = self._glyph_json(glyph_name)
        if g is None:
            raise KeyError(f"Glyph '{glyph_name}' not found")
        for d in g.get("layers") or []:
            if d.get("id") == drawing_id:
                return d
        raise KeyError(f"Drawing '{drawing_id}' not found on glyph '{glyph_name}'")

    # ── Properties & Methods (API.md parity) ─────────────────────────────────

    @property
    def upm(self) -> int:
        return int(self._summary()["upm"])

    @property
    def names(self) -> _FontNamesProxy:
        return _FontNamesProxy(self)

    @property
    def features(self) -> _FeaturesProxy:
        return _FeaturesProxy(self)

    @property
    def axes(self) -> Sequence[Axis]:
        return _ReadOnlySequence(
            [Axis(self, str(ax.get("tag") or ax.get("id"))) for ax in self._summary()["axes"]]
        )

    @property
    def stations(self) -> Sequence[Station]:
        return _ReadOnlySequence([Station(self, str(st["id"])) for st in self._summary()["stations"]])

    @property
    def instances(self) -> Sequence[Instance]:
        return _ReadOnlySequence(
            [Instance(self, str(inst["id"])) for inst in self._summary()["instances"]]
        )

    @property
    def glyphs(self) -> _GlyphCollection:
        return _GlyphCollection(self)

    @property
    def first_kern_groups(self) -> dict[str, list[str]]:
        return dict(self._summary()["first_kern_groups"])

    @first_kern_groups.setter
    def first_kern_groups(self, value: dict[str, list[str]]) -> None:
        _core.set_kern_groups(self._handle, True, json.dumps(value))

    @property
    def second_kern_groups(self) -> dict[str, list[str]]:
        return dict(self._summary()["second_kern_groups"])

    @second_kern_groups.setter
    def second_kern_groups(self, value: dict[str, list[str]]) -> None:
        _core.set_kern_groups(self._handle, False, json.dumps(value))

    def findAxisByTag(self, tag: str) -> Axis | None:
        for ax in self._summary()["axes"]:
            if ax.get("tag") == tag:
                return Axis(self, str(ax.get("tag")))
        return None

    def findStation(self, station_id: str) -> Station | None:
        for st in self._summary()["stations"]:
            if st.get("id") == station_id:
                return Station(self, station_id)
        return None

    def findGlyph(self, name: str) -> Glyph | None:
        if self._glyph_json(name) is None:
            return None
        return Glyph(self, name)

    def findGlyphByCodepoint(self, codepoint: int) -> Glyph | None:
        name = _core.find_glyph_by_codepoint(self._handle, int(codepoint))
        return Glyph(self, name) if name is not None else None

    def addGlyph(
        self, name: str, category: str = "Base", *, codepoints: list[int] | None = None
    ) -> Glyph:
        _core.add_glyph(self._handle, str(name), str(category), list(codepoints or []))
        return Glyph(self, str(name))

    def duplicateGlyph(self, glyph: Glyph, new_name: str) -> Glyph:
        _core.duplicate_glyph(self._handle, glyph.name, str(new_name))
        return Glyph(self, str(new_name))

    def renameGlyphs(self, rename_map: Iterable[tuple[str, str]] | dict[str, str]) -> None:
        pairs = (
            [(str(k), str(v)) for k, v in rename_map.items()]
            if isinstance(rename_map, dict)
            else [(str(a), str(b)) for a, b in rename_map]
        )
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

    def rebuildAutomaticCompositesForKerningGroupMembership(
        self, pair_side: str, glyph_names: Iterable[str]
    ) -> set[str]:
        # Eager recomposition already ran when `first_kern_groups`/`second_kern_groups` was set.
        _ = (pair_side, list(glyph_names))
        return set()

    def getPluginSetting(self, plugin_id: str, setting_id: str) -> Any:
        raw = _core.get_plugin_setting(self._handle, str(plugin_id), str(setting_id))
        return json.loads(raw) if raw is not None else None

    def setPluginSetting(self, plugin_id: str, setting_id: str, value: Any) -> None:
        _core.set_plugin_setting(self._handle, str(plugin_id), str(setting_id), json.dumps(value))

    def analyzeOpenTypeCode(self, code: str) -> dict[str, bool]:
        return json.loads(_core.analyze_opentype_code_py(str(code)))

    def __eq__(self, other: object) -> bool:
        return isinstance(other, Font) and self._handle == other._handle

    def __hash__(self) -> int:
        return hash(("Font", self._handle))

    def __repr__(self) -> str:
        s = self._summary()
        family_name = _format_repr_name((s.get("names") or {}).get("family_name"))
        glyph_count = len(s.get("glyph_order") or [])
        station_count = len(s.get("stations") or [])
        axis_count = len(s.get("axes") or [])
        info = f" {axis_count} axes, {station_count} stations" if station_count > 1 else ""
        return f'<Font "{family_name}" {glyph_count} glyphs{info}>'

    def __str__(self) -> str:
        return self.__repr__()


def shape_ttf_bytes(
    ttf_bytes: bytes,
    text: str,
    *,
    location: dict[str, float] | None = None,
    features: Iterable[str] | None = None,
) -> list[ShapedGlyph]:
    """Shape `text` directly against compiled TTF/OTF bytes via pure-Rust `harfrust`."""
    vars_list = [(str(k), float(v)) for k, v in (location or {}).items()]
    feats_list = [str(f) for f in (features or ())]
    raw = json.loads(_core.shape_ttf(bytes(ttf_bytes), str(text), vars_list, feats_list))
    return [ShapedGlyph(**item) for item in raw]
