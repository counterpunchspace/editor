"""Unit tests for PyodideJSBackend & fonteditor.py fixes (CW-4, CW-5, CW-6)."""

from __future__ import annotations

import importlib
import importlib.util
import json
from pathlib import Path
import sys
import types
import weakref

import pytest


class _JsNull:
    pass


class _JsUndefined:
    pass


class _JsArray(list):
    @property
    def length(self) -> int:
        return len(self)


def _install_fake_pyodide(monkeypatch: pytest.MonkeyPatch, rust_backend: object | None = None):
    """Install lightweight fake `js` and `pyodide.ffi` modules for unit testing."""
    symbols: dict[str, object] = {}

    class _Symbol:
        @staticmethod
        def _for(name: str) -> object:
            return symbols.setdefault(name, object())

    setattr(_Symbol, "for", _Symbol._for)

    global_this: dict[object, object] = {}
    if rust_backend is not None:
        global_this[_Symbol._for("counterpunch.rustDocBackend")] = rust_backend

    class _Reflect:
        @staticmethod
        def get(target, key):
            if isinstance(target, dict):
                return target.get(key)
            if isinstance(target, list):
                return target[int(key)]
            return getattr(target, key, None)

        @staticmethod
        def set(target, key, value):
            if isinstance(target, dict):
                target[key] = value
            else:
                setattr(target, key, value)
            return True

        @staticmethod
        def deleteProperty(target, key):
            if isinstance(target, dict):
                target.pop(key, None)
            elif hasattr(target, key):
                delattr(target, key)
            return True

    class _JSON:
        stringify_calls = 0

        @classmethod
        def stringify(cls, val):
            cls.stringify_calls += 1
            if isinstance(val, (_JsNull, _JsUndefined)) or val is None:
                return _JsUndefined()
            return json.dumps(val)

    class _ObjectPrototype:
        @staticmethod
        def toString_call(obj):
            tag = getattr(obj, "_js_tag", None)
            if tag:
                return f"[object {tag}]"
            return f"[object {type(obj).__name__}]"

    class _ToString:
        @staticmethod
        def call(obj):
            return _ObjectPrototype.toString_call(obj)

    _ObjectPrototype.toString = _ToString  # type: ignore[attr-defined]

    class _Object:
        prototype = _ObjectPrototype

        @staticmethod
        def fromEntries(x):
            return dict(x)

        @staticmethod
        def keys(x):
            return _JsArray(list(x.keys())) if isinstance(x, dict) else _JsArray([])

    class _Array:
        @staticmethod
        def isArray(x):
            return isinstance(x, (list, _JsArray))

    setattr(_Array, "from", lambda x: _JsArray(list(x)))

    fake_js = types.ModuleType("js")
    fake_js.JSON = _JSON  # type: ignore[attr-defined]
    fake_js.Reflect = _Reflect  # type: ignore[attr-defined]
    fake_js.Object = _Object  # type: ignore[attr-defined]
    fake_js.Array = _Array  # type: ignore[attr-defined]
    fake_js.Symbol = _Symbol  # type: ignore[attr-defined]
    fake_js.globalThis = global_this  # type: ignore[attr-defined]

    class _JsProxy:
        pass

    fake_ffi = types.ModuleType("pyodide.ffi")
    fake_ffi.JsNull = _JsNull  # type: ignore[attr-defined]
    fake_ffi.JsUndefined = _JsUndefined  # type: ignore[attr-defined]
    fake_ffi.JsProxy = _JsProxy  # type: ignore[attr-defined]
    fake_ffi.to_js = lambda val, **_kw: val  # type: ignore[attr-defined]

    fake_pyodide = types.ModuleType("pyodide")
    fake_pyodide.ffi = fake_ffi  # type: ignore[attr-defined]

    monkeypatch.setitem(sys.modules, "js", fake_js)
    monkeypatch.setitem(sys.modules, "pyodide", fake_pyodide)
    monkeypatch.setitem(sys.modules, "pyodide.ffi", fake_ffi)

    sys.modules.pop("counterpunch._backend_pyodide", None)
    mod = importlib.import_module("counterpunch._backend_pyodide")
    return mod, fake_js


class _FakeDrawing:
    _js_tag = "Drawing"

    def __init__(self, drawing_id: str, width: float = 500.0, bbox: object = None) -> None:
        self.id = drawing_id
        self.width = width
        self._bbox = bbox
        self.to_json_calls = 0

    def getBoundingBox(self, include_anchors: bool):
        self._last_include_anchors = include_anchors
        return self._bbox

    def toJSON(self):
        self.to_json_calls += 1
        return {"id": self.id, "width": self.width, "shapes": [], "anchors": []}


class _FakeGlyph:
    _js_tag = "Glyph"

    def __init__(self, name: str, drawings: dict[str, _FakeDrawing] | None = None) -> None:
        self.name = name
        self._drawings = drawings or {"d1": _FakeDrawing("d1")}
        self.data_reads = 0

    @property
    def data(self):
        self.data_reads += 1
        return {
            "name": self.name,
            "category": "Base",
            "codepoints": [],
            "layers": [d.toJSON() for d in self._drawings.values()],
        }

    def findDrawingById(self, drawing_id: str):
        return self._drawings.get(drawing_id, _JsNull())


class _FakeJsFont:
    _js_tag = "Font"

    def __init__(self, doc_handle: int = 1, glyphs: list[_FakeGlyph] | None = None) -> None:
        self.docHandle = doc_handle
        self.upm = 1000
        self.version = [1, 0]
        self._glyph_map = {g.name: g for g in (glyphs or [_FakeGlyph("a")])}
        self.axes = _JsArray([])
        self.stations = _JsArray([])
        self.instances = _JsArray([])
        self.names = {}
        self.features = {"classes": {}, "prefixes": {}, "features": []}
        self.first_kern_groups = {}
        self.second_kern_groups = {}
        self.format_specific = {}
        self.close_calls = 0
        self.find_glyph_calls = 0
        self.clones: list[_FakeJsFont] = []

    @property
    def glyphs(self):
        return _JsArray(list(self._glyph_map.values()))

    def findGlyph(self, name: str):
        self.find_glyph_calls += 1
        return self._glyph_map.get(name, _JsNull())

    def addGlyph(self, name: str, category: str):
        g = _FakeGlyph(name)
        self._glyph_map[name] = g
        return g

    def copy(self):
        clone = _FakeJsFont(doc_handle=self.docHandle + 100 + len(self.clones))
        self.clones.append(clone)
        return clone

    def close(self):
        self.close_calls += 1

    def toJSON(self):
        return {}


def test_cw4_drawing_bounds_uses_to_py_json_and_handles_nullish(monkeypatch: pytest.MonkeyPatch) -> None:
    """CW-4: PyodideJSBackend.drawing_bounds converts JS bbox via _to_py_json and handles nullish."""
    mod, _fake_js = _install_fake_pyodide(monkeypatch)
    d_box = _FakeDrawing("d_box", bbox={"minX": 10, "minY": -20, "maxX": 450.5, "maxY": 700})
    d_null = _FakeDrawing("d_null", bbox=_JsNull())
    d_undef = _FakeDrawing("d_undef", bbox=_JsUndefined())
    d_none = _FakeDrawing("d_none", bbox=None)
    js_font = _FakeJsFont(
        glyphs=[_FakeGlyph("a", {"d_box": d_box, "d_null": d_null, "d_undef": d_undef, "d_none": d_none})]
    )
    backend = mod.PyodideJSBackend(js_font)

    assert backend.drawing_bounds("a", "d_box", True) == (10.0, -20.0, 450.5, 700.0)
    assert d_box._last_include_anchors is True
    assert backend.drawing_bounds("a", "d_null", False) is None
    assert backend.drawing_bounds("a", "d_undef", False) is None
    assert backend.drawing_bounds("a", "d_none", False) is None


def test_cw5_borrowed_vs_owned_js_font_close(monkeypatch: pytest.MonkeyPatch) -> None:
    """CW-5: Borrowed PyodideJSBackend never closes js_font; copy_font() owns and closes once."""
    mod, _fake_js = _install_fake_pyodide(monkeypatch)
    js_font = _FakeJsFont()

    borrowed = mod.PyodideJSBackend(js_font)
    assert borrowed._owns_js_font is False
    borrowed.close()
    borrowed.close()
    assert js_font.close_calls == 0

    cloned_backend = borrowed.copy_font()
    assert cloned_backend._owns_js_font is True
    cloned_js = js_font.clones[0]
    assert cloned_js.close_calls == 0

    cloned_backend.close()
    assert cloned_js.close_calls == 1
    # Idempotent on repeated close (e.g. context manager exit + __del__)
    cloned_backend.close()
    assert cloned_js.close_calls == 1
    assert js_font.close_calls == 0


def test_cw5_wrap_unified_font_has_no_strong_reference_cycle(monkeypatch: pytest.MonkeyPatch) -> None:
    """CW-5: fonteditor._wrap_unified_font uses weakref in holder so Font collects without a cycle."""
    _install_fake_pyodide(monkeypatch)

    fonteditor_path = Path(__file__).resolve().parents[2] / "webapp" / "py" / "fonteditor.py"
    spec = importlib.util.spec_from_file_location("_test_fonteditor_cw5", fonteditor_path)
    assert spec is not None and spec.loader is not None
    fe_mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(fe_mod)

    js_font = _FakeJsFont()
    font_w = fe_mod._wrap_unified_font(js_font)
    font_ref = weakref.ref(font_w)
    backend_ref = weakref.ref(font_w._backend)

    # Sanity check: _wrap_ext resolves wrapped model while alive
    wrapped_g = font_w._backend._wrap_js_ext(js_font.findGlyph("a"), "Font", "findGlyph")
    assert wrapped_g.name == "a"
    del wrapped_g

    # Dropping the strong reference must collect immediately via refcount (no cycle!)
    del font_w
    assert font_ref() is None
    assert backend_ref() is None
    # Borrowed browser font is still untouched
    assert js_font.close_calls == 0


def test_cw6_revision_cache_invalidation_and_lru_bounds(monkeypatch: pytest.MonkeyPatch) -> None:
    """CW-6: PyodideJSBackend caches summary/glyph/drawing per revision, invalidates on writes, and bounds LRU."""
    rev_state = {"rev": 1}

    class _FakeRustBackend:
        def doc_revision(self, handle: int) -> int:
            return rev_state["rev"]

    mod, _fake_js = _install_fake_pyodide(monkeypatch, rust_backend=_FakeRustBackend())
    d1 = _FakeDrawing("d1", width=500.0)
    g_a = _FakeGlyph("a", {"d1": d1})
    js_font = _FakeJsFont(doc_handle=7, glyphs=[g_a])
    backend = mod.PyodideJSBackend(js_font)

    # 1. Repeated font_summary / glyph_json / drawing_json hit cache without re-reading JS
    s1 = backend.font_summary()
    s2 = backend.font_summary()
    assert s1 is s2
    assert s1["upm"] == 1000

    gj1 = backend.glyph_json("a")
    gj2 = backend.glyph_json("a")
    assert gj1 is gj2
    assert g_a.data_reads == 1

    dj1 = backend.drawing_json("a", "d1")
    dj2 = backend.drawing_json("a", "d1")
    assert dj1 is dj2
    # toJSON was called once during glyph_json("a") and once during drawing_json("a", "d1")
    assert d1.to_json_calls == 2

    # 2. Python-side mutation invalidates all caches immediately even if JS rev hasn't changed
    backend.set_drawing_width("a", "d1", 620.0)
    dj3 = backend.drawing_json("a", "d1")
    assert dj3["width"] == 620.0
    assert d1.to_json_calls == 3

    # 3. External JS revision bump invalidates caches automatically
    js_font.upm = 2000
    rev_state["rev"] = 2
    s3 = backend.font_summary()
    assert s3["upm"] == 2000
    assert s3 is not s1

    # 4. Bounded LRU eviction at 256 entries
    many_glyphs = [_FakeGlyph(f"g{i}") for i in range(300)]
    big_font = _FakeJsFont(doc_handle=8, glyphs=many_glyphs)
    big_backend = mod.PyodideJSBackend(big_font)
    for i in range(300):
        big_backend.glyph_json(f"g{i}")
        big_backend.drawing_json(f"g{i}", "d1")
    assert len(big_backend._glyph_cache) == 256
    assert len(big_backend._drawing_cache) == 256
    assert "g0" not in big_backend._glyph_cache
    assert "g299" in big_backend._glyph_cache
    assert ("g0", "d1") not in big_backend._drawing_cache
    assert ("g299", "d1") in big_backend._drawing_cache
