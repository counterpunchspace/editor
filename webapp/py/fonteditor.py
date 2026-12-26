# Copyright (C) 2025 Yanone
# SPDX-License-Identifier: GPL-3.0-or-later
"""FontEditor Python Module — live Pyodide bridge to Counterpunch's font model."""

from collections.abc import MutableMapping, MutableSequence
from copy import deepcopy
from keyword import iskeyword
import json
import weakref

import js
import pyodide.ffi

try:
    from counterpunch.model import Font as _UnifiedFont, _ModelBase as _UnifiedModelBase
    from counterpunch._backend_pyodide import PyodideJSBackend as _PyodideJSBackend
    _UNIFIED_MODEL_AVAILABLE = True
except ImportError:
    _UnifiedFont = None
    _UnifiedModelBase = None
    _PyodideJSBackend = None
    _UNIFIED_MODEL_AVAILABLE = False

_JS_UNDEFINED_TYPE = getattr(pyodide.ffi, 'JsUndefined', None)

_DICT_LIKE_FIELDS_BY_CLASS = {
    'Anchor': {'format_specific'},
    'Axis': {'name', 'format_specific'},
    'Component': {'location', 'format_specific', 'transform'},
    'Features': {'classes', 'prefixes'},
    'Font': {
        'custom_ot_values', 'features', 'first_kern_groups', 'format_specific',
        'names', 'second_kern_groups', 'variation_sequences',
    },
    'Glyph': set(),
    'Guide': {'color', 'format_specific', 'pos'},
    'Instance': {'custom_names', 'format_specific', 'location', 'name'},
    'FeatureVariationGlyph': set(),
    'Drawing': {'color', 'format_specific', 'location', 'station', 'smart_component_location'},
    'Station': {'custom_ot_values', 'format_specific', 'kerning', 'kerning_rtl', 'location', 'metrics', 'name'},
    'Node': {'format_specific'},
    'Path': {'format_specific'},
    'Shape': set(),
}

_WRAPPED_OBJECT_FIELDS_BY_CLASS = {'Glyph': {'category', 'glyphData'}}
_SNAPSHOT_OBJECT_ATTRS = frozenset({'category', 'glyphData'})
_PLAIN_JS_OBJECT_CONSTRUCTORS = frozenset({'', 'Object', 'Proxy', 'LiveMutableProxy'})
_DELETABLE_LIST_ATTRS = {
    ('Path', 'nodes'): 'removeNode',
    ('Drawing', 'anchors'): 'removeAnchor',
    ('Drawing', 'shapes'): 'removeShape',
}


def _is_js_null_or_undefined(value):
    t = type(value)
    return t is pyodide.ffi.JsNull or (_JS_UNDEFINED_TYPE is not None and t is _JS_UNDEFINED_TYPE)


def _get_constructor_name(value):
    try:
        return str(value.constructor.name)
    except Exception:
        return ''


def _get_object_tag(value):
    try:
        return str(js.Object.prototype.toString.call(value))
    except Exception:
        return ''


def _infer_model_class_name(value):
    tag = _get_object_tag(value)
    if tag.startswith('[object ') and tag.endswith(']'):
        tag_name = tag[8:-1]
        if tag_name in _DICT_LIKE_FIELDS_BY_CLASS:
            return tag_name
    return _get_constructor_name(value)


def _is_unified_model_obj(value):
    return _UNIFIED_MODEL_AVAILABLE and isinstance(value, _UnifiedModelBase)


def _is_real_js_font(value):
    if not _UNIFIED_MODEL_AVAILABLE or _infer_model_class_name(value) != 'Font':
        return False
    return _is_js_function(getattr(value, 'toJSON', None))


def _wrap_unified_font(js_font):
    holder = {}

    def _wrap_ext(val, owner_cls=None, attr_name=None):
        if _is_js_null_or_undefined(val):
            return None
        if _is_unified_model_obj(val):
            return val
        font_ref = holder.get('font')
        backend_ref = holder.get('backend')
        font_w = font_ref() if font_ref is not None else None
        backend = backend_ref() if backend_ref is not None else None
        if backend is not None and font_w is not None and not _is_python_scalar_or_container(val):
            wrapped_model = backend.wrap_js_model(val, font_w)
            if wrapped_model is not None:
                return wrapped_model
        return _wrap_js_value(val, owner_cls, attr_name)

    def _unwrap_ext(val):
        if isinstance(val, tuple) and len(val) == 2 and val[0] == '__selection__':
            return _unwrap_drawing_selection_value(val[1])
        return _unwrap_py_value(val)

    def _make_sel_proxy(js_drawing, backend):
        font_ref = holder.get('font')
        font_w = font_ref() if font_ref is not None else None
        return DrawingSelectionProxy(js_drawing, backend=backend, font_wrapper=font_w)

    backend = _PyodideJSBackend(
        js_font,
        wrap_js_ext=_wrap_ext,
        unwrap_py_ext=_unwrap_ext,
        make_selection_proxy=_make_sel_proxy,
    )
    font_w = _UnifiedFont(backend)
    holder['backend'] = weakref.ref(backend)
    holder['font'] = weakref.ref(font_w)
    return font_w


def _as_model_proxy(value):
    if value is None or _is_js_null_or_undefined(value):
        return None
    if _is_unified_model_obj(value):
        return value
    if _is_real_js_font(value):
        return _wrap_unified_font(value)
    return value if isinstance(value, ModelObjectProxy) else ModelObjectProxy(_unwrap_py_value(value))


def _is_js_function(value):
    if isinstance(value, (ModelObjectProxy, LiveDictProxy, LiveMapProxy, LiveListProxy)):
        return False
    if isinstance(value, pyodide.ffi.JsProxy):
        try:
            return str(getattr(value, 'typeof', '')) == 'function'
        except Exception:
            return _get_object_tag(value) in ('[object Function]', '[object AsyncFunction]')
    return callable(value)


def _is_plain_python_json_value(value):
    if value is None or isinstance(value, (str, int, float, bool)):
        return True
    if isinstance(value, dict):
        return all(isinstance(k, str) and _is_plain_python_json_value(v) for k, v in value.items())
    if isinstance(value, (list, tuple)):
        return all(_is_plain_python_json_value(v) for v in value)
    return False


def _js_proxy_to_py_dict(value):
    candidates = []
    to_py = getattr(value, 'to_py', None)
    if to_py is not None:
        try:
            converted = to_py()
            if isinstance(converted, dict) and _is_plain_python_json_value(converted):
                candidates.append(converted)
        except Exception:
            pass
    try:
        json_text = js.JSON.stringify(value)
        if json_text is not None and not _is_js_null_or_undefined(json_text):
            text = str(json_text)
            if text not in ('', 'null', 'undefined'):
                converted = json.loads(text)
                if isinstance(converted, dict):
                    candidates.append(converted)
    except Exception:
        pass
    try:
        copied = {}
        for key in js.Object.keys(value).to_py():
            item = _js_get(value, key)
            if _is_js_null_or_undefined(item):
                copied[key] = None
                continue
            nested = (
                _js_proxy_to_py_dict(item)
                if (_is_js_proxy_value(item) or _is_plain_js_object(item))
                and not _is_js_array(item) and not _is_js_function(item)
                else None
            )
            if nested is not None:
                copied[key] = nested
            elif _is_js_array(item) and hasattr(item, 'to_py'):
                copied[key] = item.to_py()
            else:
                copied[key] = item
        candidates.append(copied)
    except Exception:
        pass
    nonempty = [c for c in candidates if c]
    return max(nonempty, key=len) if nonempty else (candidates[0] if candidates else None)


def _is_js_array(value):
    try:
        if bool(js.Array.isArray(value)):
            return True
    except Exception:
        pass
    return _get_object_tag(value) == '[object Array]' or _get_constructor_name(value) == 'Array'


def _is_js_proxy_value(value):
    try:
        return isinstance(value, pyodide.ffi.JsProxy)
    except TypeError:
        return False


def _is_python_scalar_or_container(value):
    return value is None or isinstance(value, (str, int, float, bool, dict, list, tuple, bytes))


def _is_js_map(value):
    if _is_python_scalar_or_container(value):
        return False
    return _get_constructor_name(value) == 'Map' or _get_object_tag(value) == '[object Map]'


def _is_plain_js_object(value):
    if isinstance(value, (ModelObjectProxy, LiveDictProxy, LiveMapProxy, LiveListProxy)):
        return False
    if _is_python_scalar_or_container(value) or _is_js_array(value) or _is_js_map(value) or _is_js_function(value):
        return False
    if _infer_model_class_name(value) in _DICT_LIKE_FIELDS_BY_CLASS:
        return False
    if _get_constructor_name(value) not in _PLAIN_JS_OBJECT_CONSTRUCTORS and _get_object_tag(value) != '[object Object]':
        return False
    try:
        js.Object.keys(value)
        return True
    except Exception:
        return False


def _unwrap_py_value(value):
    if _is_unified_model_obj(value): return value._get_backend().resolve_js_object(value)
    if isinstance(value, (ModelObjectProxy, LiveDictProxy)): return value._js_obj
    if isinstance(value, LiveMapProxy): return value._js_map
    if isinstance(value, LiveListProxy): return value._js_array
    if isinstance(value, (dict, list, tuple, set, frozenset)):
        return pyodide.ffi.to_js(_unwrap_nested_proxies(value), dict_converter=js.Object.fromEntries)
    return value


def _unwrap_nested_proxies(value):
    if isinstance(value, dict): return {k: _unwrap_nested_proxies(v) for k, v in value.items()}
    if isinstance(value, (list, tuple, set, frozenset)): return [_unwrap_nested_proxies(v) for v in value]
    if _is_unified_model_obj(value) or isinstance(value, (ModelObjectProxy, LiveDictProxy, LiveMapProxy, LiveListProxy)):
        return _unwrap_py_value(value)
    return value


def _materialize_py_value(value):
    if isinstance(value, (LiveDictProxy, LiveMapProxy, LiveListProxy)): return value.to_py()
    if _is_unified_model_obj(value) or isinstance(value, ModelObjectProxy): return value
    if _is_js_map(value) or _is_plain_js_object(value):
        wrapped = _wrap_js_value(value)
        if wrapped is not value and hasattr(wrapped, 'to_py'):
            return wrapped.to_py()
    return value


def _js_get(target, key): return js.Reflect.get(target, key)
def _js_set(target, key, value): js.Reflect.set(target, key, value)


def _js_has_property(target, key):
    try:
        return bool(js.Reflect.has(target, key))
    except Exception:
        try:
            return bool(js.Object.prototype.hasOwnProperty.call(target, key))
        except Exception:
            return False


def _is_mapping_assignment_value(value):
    return (
        isinstance(value, (LiveDictProxy, LiveMapProxy, ModelObjectProxy, MutableMapping))
        or (isinstance(value, pyodide.ffi.JsProxy) and (_is_plain_js_object(value) or _is_js_map(value)))
    )


_GLYPH_DATA_DICTS = {}


def _glyph_data_dict(value):
    key = (_js_get(value, 'codepoint'), _js_get(value, 'glyph_name'))
    if not all(isinstance(part, (int, float, str)) for part in key):
        return _js_proxy_to_py_dict(value)
    converted = _GLYPH_DATA_DICTS.get(key)
    if converted is None:
        converted = _js_proxy_to_py_dict(value)
        if converted is None:
            return None
        _GLYPH_DATA_DICTS[key] = converted
    return deepcopy(converted)


def _wrap_js_value(value, owner_class_name=None, attr_name=None):
    if _is_js_null_or_undefined(value): return None
    if isinstance(value, (ModelObjectProxy, LiveDictProxy, LiveMapProxy, LiveListProxy)): return value
    if _is_js_array(value): return LiveListProxy(value)
    constructor_name = _infer_model_class_name(value)
    owner = owner_class_name or constructor_name
    dict_fields = _DICT_LIKE_FIELDS_BY_CLASS.get(owner, set())
    wrap_object_fields = _WRAPPED_OBJECT_FIELDS_BY_CLASS.get(owner, set())
    if bool(attr_name) and (attr_name in _SNAPSHOT_OBJECT_ATTRS or attr_name in wrap_object_fields) and not _is_python_scalar_or_container(value):
        converted = _glyph_data_dict(value) if attr_name == 'glyphData' else _js_proxy_to_py_dict(value)
        if converted is not None:
            return converted
    if constructor_name in _DICT_LIKE_FIELDS_BY_CLASS: return ModelObjectProxy(value)
    if _is_js_map(value): return LiveMapProxy(value)
    if (bool(attr_name) and attr_name in dict_fields) or _is_plain_js_object(value):
        norm = _normalize_kerning_key if owner == 'Station' and attr_name in ('kerning', 'kerning_rtl') else None
        return LiveDictProxy(value, normalize_key=norm)
    return value


def _unwrap_drawing_selection_value(value):
    if value is None: items = []
    elif isinstance(value, DrawingSelectionProxy): items = list(value)
    elif isinstance(value, LiveListProxy): items = [value[i] for i in range(len(value))]
    elif isinstance(value, pyodide.ffi.JsProxy) and _is_js_array(value): return value
    elif isinstance(value, (list, tuple)): items = list(value)
    else: items = [value]
    return pyodide.ffi.to_js([_unwrap_py_value(item) for item in items], dict_converter=js.Object.fromEntries)


def _normalize_kerning_key(key):
    return f'{key[0]}:{key[1]}' if isinstance(key, tuple) and len(key) == 2 else str(key)


class _AttrMappingProxy(MutableMapping):
    def _is_attr_key(self, name):
        return isinstance(name, str) and name.isidentifier() and not iskeyword(name)

    def __or__(self, other):
        return {**self.to_py(), **other} if isinstance(other, (dict, MutableMapping)) else NotImplemented

    def __ror__(self, other):
        return {**dict(other), **self.to_py()} if isinstance(other, (dict, MutableMapping)) else NotImplemented
    def as_dict(self): return self.to_py()
    def __repr__(self): return repr(self.to_py())
    __str__ = __repr__

    def __getattr__(self, name):
        if self._is_attr_key(name):
            try: return self[name]
            except KeyError as err: raise AttributeError(name) from err
        raise AttributeError(name)

    def __setattr__(self, name, value):
        if name.startswith('_') or not self._is_attr_key(name):
            object.__setattr__(self, name, value)
        else:
            self[name] = value

    def __delattr__(self, name):
        if self._is_attr_key(name):
            try:
                del self[name]
                return
            except KeyError as err:
                raise AttributeError(name) from err
        object.__delattr__(self, name)


def _check_dict_overwrite(key_label, existing, value, allow_js_map=False):
    if (_is_plain_js_object(existing) or (allow_js_map and _is_js_map(existing))) and not _is_mapping_assignment_value(value):
        raise TypeError(
            f"Cannot overwrite dictionary entry '{key_label}' with non-dictionary value ({type(value).__name__}). "
            f"Use '{key_label}[\"dflt\"] = ...' for language values, or assign a full mapping like "
            f"{key_label} = {{\"dflt\": ...}}."
        )


class LiveDictProxy(_AttrMappingProxy):
    def __init__(self, js_obj, normalize_key=None):
        object.__setattr__(self, '_js_obj', js_obj)
        object.__setattr__(self, '_normalize_key', normalize_key)

    def _norm(self, key):
        norm = object.__getattribute__(self, '_normalize_key')
        return norm(key) if norm is not None else str(key)

    def __getitem__(self, key):
        k = self._norm(key)
        if not _js_has_property(self._js_obj, k): raise KeyError(key)
        return _wrap_js_value(_js_get(self._js_obj, k))

    def __setitem__(self, key, value):
        k = self._norm(key)
        if bool(js.Object.prototype.hasOwnProperty.call(self._js_obj, k)):
            _check_dict_overwrite(k, _js_get(self._js_obj, k), value)
        _js_set(self._js_obj, k, _unwrap_py_value(value))

    def __delitem__(self, key):
        k = self._norm(key)
        if not bool(js.Object.prototype.hasOwnProperty.call(self._js_obj, k)): raise KeyError(key)
        js.Reflect.deleteProperty(self._js_obj, k)
    def __contains__(self, key): return _js_has_property(self._js_obj, self._norm(key))
    def __iter__(self): return iter(js.Object.keys(self._js_obj).to_py())
    def __len__(self): return int(js.Object.keys(self._js_obj).length)
    def to_py(self): return {k: _materialize_py_value(self[k]) for k in js.Object.keys(self._js_obj).to_py()}


class LiveMapProxy(_AttrMappingProxy):
    def __init__(self, js_map):
        object.__setattr__(self, '_js_map', js_map)

    def __getitem__(self, key):
        if not bool(self._js_map.has(key)): raise KeyError(key)
        return _wrap_js_value(self._js_map.get(key))

    def __setitem__(self, key, value):
        if bool(self._js_map.has(key)):
            _check_dict_overwrite(key, self._js_map.get(key), value, allow_js_map=True)
        self._js_map.set(key, _unwrap_py_value(value))

    def __delitem__(self, key):
        if not bool(self._js_map.delete(key)): raise KeyError(key)
    def __iter__(self): return iter(getattr(js.Array, 'from')(self._js_map.keys()).to_py())
    def __len__(self): return int(self._js_map.size)
    def to_py(self): return {k: _materialize_py_value(self[k]) for k in self}


class LiveListProxy(MutableSequence):
    def __init__(self, js_array): self._js_array = js_array
    def __len__(self):
        if self._js_array is None or _is_js_null_or_undefined(self._js_array):
            return 0
        return int(self._js_array.length)

    def __getitem__(self, index):
        if isinstance(index, slice):
            return [self[i] for i in range(*index.indices(len(self)))]
        return _wrap_js_value(_js_get(self._js_array, index))

    def __setitem__(self, index, value):
        if isinstance(index, slice): raise TypeError('Slice assignment is not supported')
        _js_set(self._js_array, index, _unwrap_py_value(value))
    def __delitem__(self, index): self._js_array.splice(index, 1)
    def insert(self, index, value): self._js_array.splice(index, 0, _unwrap_py_value(value))
    def __iter__(self):
        for i in range(len(self)): yield self[i]
    def to_py(self): return [_materialize_py_value(item) for item in self]
    def __repr__(self): return repr(self.to_py())
    __str__ = __repr__


class GlyphListProxy(LiveListProxy):
    """Live glyph collection supporting `font.glyphs["a"]`, `"a" in font.glyphs`, and `.get()`."""

    def __init__(self, js_array, font_js_obj):
        super().__init__(js_array)
        self._font_js_obj = font_js_obj

    def __getitem__(self, index):
        if isinstance(index, str):
            found = self._font_js_obj.findGlyph(index)
            if found is None or _is_js_null_or_undefined(found): raise KeyError(index)
            return _wrap_js_value(found)
        return super().__getitem__(index)

    def __contains__(self, item):
        if isinstance(item, str):
            found = self._font_js_obj.findGlyph(item)
            return found is not None and not _is_js_null_or_undefined(found)
        return any(g == item for g in self)

    def get(self, name, default=None):
        found = self._font_js_obj.findGlyph(str(name))
        return default if (found is None or _is_js_null_or_undefined(found)) else _wrap_js_value(found)


class DeletableListProxy(LiveListProxy):
    """Live sequence routing `del seq[i]` and `seq.pop(i)` to an owner removal method."""

    def __init__(self, js_array, delete_fn):
        super().__init__(js_array)
        self._delete_fn = delete_fn

    def _norm_idx(self, index):
        n = len(self)
        idx = index if index >= 0 else n + index
        if idx < 0 or idx >= n: raise IndexError(index)
        return idx
    def __delitem__(self, index): self._delete_fn(self._norm_idx(index))

    def pop(self, index=-1):
        idx = self._norm_idx(index)
        item = self[idx]
        self._delete_fn(idx)
        return item


class DrawingSelectionProxy(MutableSequence):
    def __init__(self, drawing_js_obj, backend=None, font_wrapper=None):
        self._drawing_js_obj = drawing_js_obj
        self._backend = backend
        self._font_wrapper = font_wrapper

    def _get_selection(self):
        getter = getattr(self._drawing_js_obj, '_getSelectionSnapshotForPython', None)
        return getter() if getter is not None else getattr(self._drawing_js_obj, 'selection')

    def _replace(self, items):
        setter = getattr(self._drawing_js_obj, '_setSelectionFromPython', None)
        unwrapped = _unwrap_drawing_selection_value(items)
        if setter is not None: setter(unwrapped)
        else: setattr(self._drawing_js_obj, 'selection', unwrapped)
    def __len__(self): return int(self._get_selection().length)

    def _wrap_item(self, raw_item):
        if self._backend is not None and self._font_wrapper is not None and not _is_js_null_or_undefined(raw_item):
            wrapped = self._backend.wrap_js_model(raw_item, self._font_wrapper)
            if wrapped is not None:
                return wrapped
        return _wrap_js_value(raw_item)

    def __getitem__(self, index):
        sel = self._get_selection()
        if isinstance(index, slice): return [self[i] for i in range(*index.indices(len(self)))]
        return self._wrap_item(_js_get(sel, index))

    def __setitem__(self, index, value):
        cur = self[:]
        cur[index] = list(value) if isinstance(index, slice) else value
        self._replace(cur)

    def __delitem__(self, index):
        cur = self[:]
        del cur[index]
        self._replace(cur)

    def insert(self, index, value):
        cur = self[:]
        cur.insert(index, value)
        self._replace(cur)
    def clear(self): self._replace([])

    def remove(self, value):
        cur = self[:]
        for i, item in enumerate(cur):
            if item is value or item == value or (isinstance(item, ModelObjectProxy) and isinstance(value, ModelObjectProxy) and item._js_obj is value._js_obj):
                del cur[i]
                self._replace(cur)
                return
        raise ValueError('DrawingSelectionProxy.remove(x): x not in selection')
    def to_py(self): return list(self)
    def __repr__(self): return repr(list(self))
    __str__ = __repr__


class ModelObjectProxy:
    def __init__(self, js_obj, _cls=None):
        object.__setattr__(self, '_js_obj', js_obj)
        if _cls is not None:
            object.__setattr__(self, '_cls', _cls)

    def _get_cls(self):
        cls = self.__dict__.get('_cls')
        if cls is None:
            cls = _infer_model_class_name(self._js_obj)
            object.__setattr__(self, '_cls', cls)
        return cls

    def __enter__(self): return self

    def __exit__(self, exc_type, exc, tb):
        close_fn = getattr(self._js_obj, 'close', None)
        if callable(close_fn):
            try: close_fn()
            except Exception: pass
        return False

    def __getattr__(self, name):
        cls = self._get_cls()
        if cls == 'Drawing' and name == 'selection': return DrawingSelectionProxy(self._js_obj)
        if cls == 'Font' and name == 'glyphs': return GlyphListProxy(getattr(self._js_obj, 'glyphs'), self._js_obj)
        del_method = _DELETABLE_LIST_ATTRS.get((cls, name))
        if del_method:
            raw_list = getattr(self._js_obj, name, None)
            if raw_list is None or _is_js_null_or_undefined(raw_list):
                return []
            return DeletableListProxy(raw_list, lambda idx: getattr(self._js_obj, del_method)(idx))
        if cls == 'Glyph' and name == 'anchors':
            try: raw_anchors = getattr(self._js_obj, 'anchors', None)
            except AttributeError: raw_anchors = None
            if raw_anchors is not None and not _is_js_null_or_undefined(raw_anchors):
                return _wrap_js_value(raw_anchors, cls, name)
            drawings = _wrap_js_value(getattr(self._js_obj, 'drawings', None), 'Glyph', 'drawings')
            return [a for d in (drawings or []) for a in (getattr(d, 'anchors', None) or [])]
        raw = getattr(self._js_obj, name)
        if raw is None or type(raw) in (str, int, float, bool):
            return raw
        if _is_js_function(raw):
            def method(*args, **kwargs):
                if kwargs: raise TypeError('Keyword arguments are not supported')
                return _wrap_js_value(raw(*(_unwrap_py_value(a) for a in args)))
            return method
        return _wrap_js_value(raw, cls, name)

    def __setattr__(self, name, value):
        cls = self._get_cls()
        if cls == 'Drawing' and name == 'selection':
            setattr(self._js_obj, name, _unwrap_drawing_selection_value(value))
            return
        if name in _DICT_LIKE_FIELDS_BY_CLASS.get(cls, set()) and not _is_mapping_assignment_value(value):
            raise TypeError(
                f"Cannot assign non-dictionary value ({type(value).__name__}) to dict-like field "
                f"'{cls}.{name}'. Use key assignment (e.g. {name}[\"dflt\"] = ...), or assign a full mapping."
            )
        setattr(self._js_obj, name, _unwrap_py_value(value))

    def _identity_key(self):
        cls = self._get_cls()
        if cls == 'Font': return ('Font', id(self._js_obj))
        if cls == 'Glyph': return ('Glyph', str(getattr(self._js_obj, 'name', '')))
        if cls in ('Station', 'Instance', 'Drawing'): return (cls, str(getattr(self._js_obj, 'id', '')))
        if cls == 'Axis': return ('Axis', str(getattr(self._js_obj, 'tag', '')))
        if cls == 'FeatureVariationGlyph':
            return ('FeatureVariationGlyph', str(getattr(self._js_obj, 'name', '')), str(getattr(self._js_obj, 'id', '')))
        obj_id = getattr(self._js_obj, 'id', None)
        if isinstance(obj_id, str) and obj_id: return (cls, obj_id)
        return (cls, getattr(self._js_obj, '_index', None), self.__repr__())

    def __eq__(self, other):
        return isinstance(other, ModelObjectProxy) and (self._js_obj == other._js_obj or self._identity_key() == other._identity_key())
    def __hash__(self): return hash(self._identity_key())

    def __len__(self):
        cls = self._get_cls()
        if cls == 'Path': return len(self.nodes)
        raise TypeError(f"object of type '{cls}' has no len()")

    def __iter__(self):
        cls = self._get_cls()
        if cls == 'Path': return iter(self.nodes)
        raise TypeError(f"'{cls}' object is not iterable")

    def __contains__(self, item):
        cls = self._get_cls()
        if cls == 'Path': return item in self.nodes
        raise TypeError(f"argument of type '{cls}' is not iterable")

    def __getitem__(self, key):
        cls = self._get_cls()
        if cls == 'Path' and isinstance(key, (int, slice)): return self.nodes[key]
        if cls == 'Drawing' and key == 'selection': return DrawingSelectionProxy(self._js_obj)
        return _wrap_js_value(_js_get(self._js_obj, key), cls, key if isinstance(key, str) else None)

    def __setitem__(self, key, value):
        if isinstance(key, str): self.__setattr__(key, value)
        else: _js_set(self._js_obj, key, _unwrap_py_value(value))

    def __repr__(self):
        try:
            text = str(self._js_obj.toString())
            if text and text != '[object Object]': return text
        except Exception:
            pass
        return f'<{_infer_model_class_name(self._js_obj)}>'

    __str__ = __repr__


def _cp_get_host_object():
    return js.window if hasattr(js, 'window') and type(js.window) is not pyodide.ffi.JsNull else js.self


class _FilterGlyphProxy(ModelObjectProxy):
    """Fast glyph proxy for overview filters: caches `name` as a native Python
    `str` and `_cls = 'Glyph'` to avoid repeated JS FFI lookups. For unhydrated
    sparse catalog records (`catalog_only=True`), serves `name`, `codepoints`,
    and `glyphData` directly and raises `__CP_FILTER_NEEDS_HYDRATION__` if the
    filter touches any other attribute (triggering on-demand full hydration)."""

    def __init__(self, js_obj, name, catalog_only=False, resolve_glyph_data=None):
        object.__setattr__(self, '_js_obj', js_obj)
        object.__setattr__(self, '_cls', 'Glyph')
        object.__setattr__(self, 'name', name)
        object.__setattr__(self, '_catalog_only', catalog_only)
        object.__setattr__(self, '_resolve_glyph_data', resolve_glyph_data)

    def __getattr__(self, name):
        if self.__dict__.get('_catalog_only'):
            if name == 'codepoints':
                raw_cp = getattr(self._js_obj, 'codepoints', None)
                if raw_cp is None or _is_js_null_or_undefined(raw_cp):
                    val = []
                elif hasattr(raw_cp, 'to_py'):
                    val = list(raw_cp.to_py())
                else:
                    val = list(raw_cp)
                object.__setattr__(self, 'codepoints', val)
                return val
            if name == 'glyphData':
                resolver = self.__dict__.get('_resolve_glyph_data')
                raw_gd = resolver(self._js_obj) if callable(resolver) else getattr(self._js_obj, 'glyphData', None)
                val = None if (raw_gd is None or _is_js_null_or_undefined(raw_gd)) else _wrap_js_value(raw_gd, 'Glyph', 'glyphData')
                object.__setattr__(self, 'glyphData', val)
                return val
            raise RuntimeError('__CP_FILTER_NEEDS_HYDRATION__')
        return ModelObjectProxy.__getattr__(self, name)


def _cp_classify_filter_glyphs(glyphs, classify_fn):
    if not callable(classify_fn): raise ValueError('Missing classify_glyph(glyph).')
    results = {}
    for glyph in glyphs:
        if isinstance(glyph, ModelObjectProxy) or _is_unified_model_obj(glyph):
            wrapped = glyph
            name = getattr(wrapped, 'name', None)
            if not name: continue
            name = str(name)
        else:
            raw_name = getattr(glyph, 'name', None)
            if not raw_name or _is_js_null_or_undefined(raw_name): continue
            name = str(raw_name)
            wrapped = _FilterGlyphProxy(glyph, name)
        results[name] = classify_fn(wrapped)
    return results


def _cp_classify_filter_batch(glyphs, names, catalog_flags, target, is_user, resolve_glyph_data=None):
    if is_user:
        ns = globals().get(target)
        classify_fn = ns.get('classify_glyph') if isinstance(ns, dict) else None
    else:
        classify_fn = getattr(target, 'classify_glyph', None)
    if not callable(classify_fn):
        raise ValueError('Missing classify_glyph(glyph).')
    results = {}
    has_flags = catalog_flags is not None and not _is_js_null_or_undefined(catalog_flags)
    if resolve_glyph_data is not None and _is_js_null_or_undefined(resolve_glyph_data):
        resolve_glyph_data = None
    n = len(names)
    for i in range(n):
        name = names[i]
        if not name:
            continue
        catalog_only = bool(catalog_flags[i]) if has_flags else False
        wrapped = _FilterGlyphProxy(glyphs[i], name, catalog_only=catalog_only, resolve_glyph_data=resolve_glyph_data)
        results[name] = classify_fn(wrapped)
    return results


def _cp_get_active_outline_editor():
    glyph_canvas = getattr(_cp_get_host_object(), 'glyphCanvas', None)
    if _is_js_null_or_undefined(glyph_canvas): raise RuntimeError('Glyph canvas is not available')
    oe = getattr(glyph_canvas, 'outlineEditor', None)
    if _is_js_null_or_undefined(oe) or not bool(oe.active): raise RuntimeError('No glyph is currently active in editing mode')
    return oe


def _cp_get_active_stack_entry():
    parsed = _cp_get_active_outline_editor().parseGlyphStack()
    if int(parsed.length) == 0: raise RuntimeError('Active glyph stack is empty')
    return parsed[int(parsed.length) - 1]


def _cp_get_active_glyph_and_drawing_ids():
    entry = _cp_get_active_stack_entry()
    glyph_name, drawing_id = str(entry.glyphName), str(entry.layerId)
    if not glyph_name or glyph_name == 'undefined': raise RuntimeError('Active glyph is not available')
    if not drawing_id or drawing_id == 'undefined': raise RuntimeError('Active drawing is not available')
    return glyph_name, drawing_id


def Font():
    """Get the currently active font."""
    host = _cp_get_host_object()
    getter = getattr(host, '__counterpunchGetExecutionFont', None)
    model = getter() if callable(getter) else host.currentFontModel
    if model is None or type(model) is pyodide.ffi.JsNull:
        raise RuntimeError("No font is currently open")
    return _as_model_proxy(model)


def OtherFonts():
    """Get the fonts open in Counterpunch's other windows."""
    get_models = getattr(_cp_get_host_object(), "counterpunchOtherFontModels", None)
    if get_models is None or type(get_models) is pyodide.ffi.JsNull: return []
    return [_as_model_proxy(model) for model in get_models()]


def Glyph():
    """Get the currently active glyph in outline editing mode."""
    glyph_name, _ = _cp_get_active_glyph_and_drawing_ids()
    glyph = Font().findGlyph(glyph_name)
    if glyph is None: raise RuntimeError(f'Active glyph "{glyph_name}" is not available')
    return _as_model_proxy(glyph)


def Drawing():
    """Get the currently active drawing in outline editing mode."""
    glyph_name, drawing_id = _cp_get_active_glyph_and_drawing_ids()
    glyph = Font().findGlyph(glyph_name)
    if glyph is None: raise RuntimeError(f'Active glyph "{glyph_name}" is not available')
    for drawing in glyph.drawings:
        if drawing.id == drawing_id: return drawing
    raise RuntimeError(f'Active drawing "{drawing_id}" on glyph "{glyph_name}" is not available')


def Station():
    """Get the currently selected station, or None when the current location is not a station."""
    glyph_canvas = getattr(_cp_get_host_object(), 'glyphCanvas', None)
    oe = getattr(glyph_canvas, 'outlineEditor', None)
    if not _is_js_null_or_undefined(oe) and bool(oe.active):
        return Drawing().getStation()
    tre = getattr(glyph_canvas, 'textRunEditor', None)
    if _is_js_null_or_undefined(tre): return None
    sid = getattr(tre, 'selectedStationId', None)
    if _is_js_null_or_undefined(sid) or sid is None: return None
    sid = str(sid)
    return Font().findStation(sid) if sid and sid != 'undefined' else None


def Context():
    host = _cp_get_host_object()
    if not hasattr(host, 'sharedPluginContext') or _is_js_null_or_undefined(host.sharedPluginContext): return {}
    return _wrap_js_value(host.sharedPluginContext)


def SetContextPatch(patch):
    host = _cp_get_host_object()
    if hasattr(host, 'setPendingContextPatch'): host.setPendingContextPatch(_unwrap_py_value(patch))


def Notification(title, body=''):
    """Show an OS system notification."""
    host = _cp_get_host_object()
    if host is None or not hasattr(host, 'showSystemNotification'):
        raise RuntimeError('System notifications are not available')
    host.showSystemNotification('' if title is None else str(title), '' if body is None else str(body))


_CP_COMPILE_FILTERS = {}
_CP_COMPILE_FILTER_GROUP = 'counterpunch_compilefilter_plugins'


def _cp_compile_filters_discover():
    """Load CompileFilter entry points and return their hook flags as JSON."""
    import sys
    from importlib.metadata import entry_points
    found = entry_points(group=_CP_COMPILE_FILTER_GROUP) if sys.version_info >= (3, 10) else entry_points().get(_CP_COMPILE_FILTER_GROUP, [])
    described = []
    for entry in found:
        instance = entry.load()()
        pid = getattr(instance, 'id', entry.name)
        _CP_COMPILE_FILTERS[pid] = instance
        described.append({
            'id': pid,
            'name': str(getattr(instance, 'name', '') or pid),
            'description': str(getattr(instance, 'description', '') or ''),
            'hasDrawing': callable(getattr(instance, 'filter_drawing', None)),
            'hasFont': callable(getattr(instance, 'filter_font', None)),
            'hasSetup': callable(getattr(instance, 'setup', None)),
            'hasTakedown': callable(getattr(instance, 'takedown', None)),
            'hasGuide': callable(getattr(instance, 'onGuideChange', None)),
        })
    return json.dumps(described)


def _cp_active_compile_filter_ids(stored):
    try: items = list(stored or [])
    except Exception: return []
    return [
        r['id'] for item in items
        if isinstance((r := _materialize_py_value(item)), dict)
        and isinstance(r.get('id'), str) and r['id'] and r.get('active') is True
    ]


def _cp_compile_filter_transient_anchors(glyph_name, drawing_id):
    font = Font()
    specific = getattr(font, 'format_specific', None)
    try: stored = specific['com.counterpunch.compile-filters'] if specific is not None else []
    except Exception: stored = []
    anchors = []
    for pid in _cp_active_compile_filter_ids(stored):
        method = getattr(_CP_COMPILE_FILTERS.get(str(pid)), 'transientAnchors', None)
        if callable(method):
            anchors.extend(a for a in (method(font, glyph_name, drawing_id) or []) if isinstance(a, dict))
    return json.dumps(anchors)


def _cp_compile_filter_transient_anchor(change_json):
    change = json.loads(change_json)
    method = getattr(_CP_COMPILE_FILTERS.get(change.get('pluginId')), 'onTransientAnchorChange', None)
    if not callable(method): return json.dumps({"ok": False})
    result = method(Font(), change)
    return json.dumps(result if isinstance(result, dict) else {"ok": bool(result)})


def _cp_compile_filter_setup(plugin_id):
    plugin = _CP_COMPILE_FILTERS.get(plugin_id)
    if plugin is None or not callable(getattr(plugin, 'setup', None)): return
    try:
        js.window.__cpCompileFilterSetupResult = json.dumps(plugin.setup(Font()), default=str)
    except Exception:
        import traceback
        js.window.__cpCompileFilterError = traceback.format_exc()
        raise


def _cp_compile_filter_takedown(plugin_id):
    plugin = _CP_COMPILE_FILTERS.get(plugin_id)
    if plugin is not None and callable(getattr(plugin, 'takedown', None)):
        plugin.takedown(Font())


def _cp_compile_filter_guide(plugin_id, change_json):
    plugin = _CP_COMPILE_FILTERS.get(plugin_id)
    if plugin is None or not callable(getattr(plugin, 'onGuideChange', None)): return False
    before = _materialize_py_value(Font().getPluginSetting(plugin_id, 'minimum_by_master'))
    plugin.onGuideChange(Font(), json.loads(change_json))
    after = _materialize_py_value(Font().getPluginSetting(plugin_id, 'minimum_by_master'))
    return json.dumps(before, default=str) != json.dumps(after, default=str)


def _cp_drawing_station_id(drawing):
    station_info = _materialize_py_value(getattr(drawing, 'station', None))
    if isinstance(station_info, dict):
        master_id = station_info.get('master')
        if master_id is not None:
            return str(master_id)
    get_station = getattr(drawing, 'getStation', None)
    if callable(get_station):
        station = get_station()
        if station is not None:
            sid = getattr(station, 'id', None)
            if sid is not None:
                return str(sid)
    return None


def _cp_serialize_drawing_for_compile(drawing):
    to_compile = getattr(drawing, 'toCompileJSON', None)
    if not callable(to_compile):
        return None
    return _materialize_py_value(to_compile())


def _cp_compile_filters_run(payload_json):
    """Run CompileFilter Contract 3 hooks on an isolated Font.copy() clone."""
    payload = json.loads(payload_json)
    plugins = [_CP_COMPILE_FILTERS[pid] for pid in (payload.get('ids') or []) if pid in _CP_COMPILE_FILTERS]
    raw_subset = payload.get('subset')
    subset_arg = {str(n) for n in raw_subset if n} if raw_subset else None
    chunks, anchor_shifts = [], []
    drawings_out = {}
    if plugins:
        with Font().copy() as compile_model_font:
            visited_drawings = {}
            for plugin in plugins:
                base_ctx = _cp_compile_filter_ctx(plugin, compile_model_font, subset_arg)
                draw_fn = getattr(plugin, 'filter_drawing', None)
                if callable(draw_fn):
                    target_glyphs = [compile_model_font.findGlyph(n) for n in subset_arg] if subset_arg is not None else list(compile_model_font.glyphs or [])
                    for glyph in target_glyphs:
                        if glyph is None:
                            continue
                        glyph_name = str(getattr(glyph, 'name', '') or '')
                        for drawing in list(getattr(glyph, 'drawings', None) or []):
                            if getattr(drawing, 'is_background', False):
                                continue
                            drawing_id = str(getattr(drawing, 'id', '') or '')
                            if glyph_name and drawing_id:
                                dkey = f"{glyph_name}\x1f{drawing_id}"
                                if dkey not in visited_drawings:
                                    before_data = _cp_serialize_drawing_for_compile(drawing)
                                    before_sig = json.dumps(before_data, sort_keys=True, default=str) if before_data is not None else None
                                    visited_drawings[dkey] = (drawing, before_sig)
                            get_station = getattr(drawing, 'getStation', None)
                            drawing_ctx = dict(
                                base_ctx,
                                station=get_station() if callable(get_station) else None,
                                stationId=_cp_drawing_station_id(drawing),
                            )
                            draw_fn(drawing, compile_model_font, drawing_ctx)
                font_fn = getattr(plugin, 'filter_font', None)
                if callable(font_fn):
                    result = font_fn(compile_model_font, base_ctx)
                    if isinstance(result, dict):
                        if isinstance(result.get('features'), str): chunks.append(result['features'])
                        anchor_shifts.extend(s for s in (result.get('anchorShifts') or []) if isinstance(s, dict))
            for dkey, (drawing, before_sig) in visited_drawings.items():
                after_data = _cp_serialize_drawing_for_compile(drawing)
                if after_data is None:
                    continue
                if before_sig is None or json.dumps(after_data, sort_keys=True, default=str) != before_sig:
                    drawings_out[dkey] = after_data
    return json.dumps({'drawings': drawings_out, 'features': '\n'.join(chunks), 'anchorShifts': anchor_shifts})


def _cp_compile_filter_ctx(plugin, font, subset):
    pid = getattr(plugin, 'id', '')
    settings = {}
    fs = getattr(font, 'format_specific', None)
    if fs is not None:
        raw_fs = _materialize_py_value(fs)
        if isinstance(raw_fs, dict):
            bag = raw_fs.get('com.counterpunch.plugin-settings')
            if isinstance(bag, dict):
                entry = bag.get(pid)
                if isinstance(entry, dict) and isinstance(entry.get('values'), dict):
                    settings = dict(entry['values'])
    return {'subset': subset, 'station': None, 'stationId': None, 'axes': list(getattr(font, 'axes', None) or []), 'settings': settings}
