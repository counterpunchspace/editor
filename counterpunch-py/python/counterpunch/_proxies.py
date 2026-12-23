"""Shared pure-Python live container proxies and formatting helpers for Counterpunch's Font Object Model.

Zero native (`_core`) or browser (`js` / `pyodide`) imports so this module runs
identically in standalone CPython (`counterpunch-py`) and in-browser Pyodide.
"""

from __future__ import annotations

from collections.abc import Iterator, MutableMapping, MutableSequence, Sequence
import math
from typing import Any, Callable, TypeVar

T = TypeVar("T")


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


def _i18n_name_matches_default(name_obj: Any, target: str) -> bool:
    if isinstance(name_obj, str):
        return name_obj == target
    if hasattr(name_obj, "as_dict"):
        name_obj = name_obj.as_dict()
    if isinstance(name_obj, dict):
        return name_obj.get("dflt") == target
    return False


def _i18n_name_matches_any(name_obj: Any, target: str) -> bool:
    if isinstance(name_obj, str):
        return name_obj == target
    if hasattr(name_obj, "as_dict"):
        name_obj = name_obj.as_dict()
    if isinstance(name_obj, dict):
        return any(str(v) == target for v in name_obj.values() if v is not None)
    return False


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

    def __init__(self, read_fn: Callable[[], list[int]], write_fn: Callable[[list[int]], None]) -> None:
        self._read_fn = read_fn
        self._write_fn = write_fn

    def _read(self) -> list[int]:
        return [int(cp) for cp in self._read_fn()]

    def _write(self, cps: list[int]) -> None:
        self._write_fn([int(cp) for cp in cps])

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
