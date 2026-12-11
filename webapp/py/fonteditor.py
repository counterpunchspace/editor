# Copyright (C) 2025 Yanone
#
# This program is free software: you can redistribute it and/or modify
# it under the terms of the GNU General Public License as published by
# the Free Software Foundation, either version 3 of the License, or
# (at your option) any later version.
#
# This program is distributed in the hope that it will be useful,
# but WITHOUT ANY WARRANTY; without even the implied warranty of
# MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
# GNU General Public License for more details.
#
# You should have received a copy of the GNU General Public License
# along with this program.  If not, see <https://www.gnu.org/licenses/>.

"""
FontEditor Python Module
Core functionality for font editing operations
"""

from collections.abc import MutableMapping, MutableSequence
from copy import deepcopy
from keyword import iskeyword
import json

import js
import pyodide.ffi


_JS_UNDEFINED_TYPE = getattr(pyodide.ffi, 'JsUndefined', None)


_DICT_LIKE_FIELDS_BY_CLASS = {
    'Anchor': {'format_specific'},
    'Axis': {'name', 'format_specific'},
    'Component': {'location', 'format_specific', 'transform'},
    # Features.features is an array and is wrapped via _is_js_array -> LiveListProxy.
    'Features': {'classes', 'prefixes'},
    'Font': {
        'custom_ot_values',
        'features',
        'first_kern_groups',
        'format_specific',
        'names',
        'second_kern_groups',
        'variation_sequences',
    },
    'Glyph': set(),
    'Guide': {'color', 'format_specific', 'pos'},
    'Instance': {'custom_names', 'format_specific', 'location', 'name'},
    'FeatureVariationGlyph': set(),
    'Drawing': {
        'color',
        'format_specific',
        'location',
        'station',
        'smart_component_location',
    },
    'Station': {
        # Pair maps keyed as "left:right" (glyph or @group names).
        'custom_ot_values',
        'format_specific',
        'kerning',
        'kerning_rtl',
        'location',
        'metrics',
        'name',
    },
    'Node': {'format_specific'},
    'Path': {'format_specific'},
    'Shape': set(),
}

# Object-valued fields that should wrap as live mappings even when Pyodide
# reports a Proxy constructor (for example Glyph.category's Custom object).
# Keep these out of _DICT_LIKE_FIELDS_BY_CLASS so string assignment still works
# for union types such as Glyph.category.
_WRAPPED_OBJECT_FIELDS_BY_CLASS = {
    'Glyph': {'category', 'glyphData'},
}
_SNAPSHOT_OBJECT_ATTRS = frozenset({'category', 'glyphData'})


def _is_js_null_or_undefined(value):
    if type(value) is pyodide.ffi.JsNull:
        return True
    if _JS_UNDEFINED_TYPE is not None and type(value) is _JS_UNDEFINED_TYPE:
        return True
    return False


def _get_constructor_name(value):
    try:
        return str(value.constructor.name)
    except Exception:
        return ''


def _infer_model_class_name(value):
    # Model classes name themselves through Symbol.toStringTag because the
    # bundle is minified and constructor names are mangled.
    tag = _get_object_tag(value)
    if tag.startswith('[object ') and tag.endswith(']'):
        tag_name = tag[len('[object ') : -1]
        if tag_name in _DICT_LIKE_FIELDS_BY_CLASS:
            return tag_name
    return _get_constructor_name(value)


def _as_model_proxy(value):
    if value is None or _is_js_null_or_undefined(value):
        return None
    if isinstance(value, ModelObjectProxy):
        return value
    return ModelObjectProxy(_unwrap_py_value(value))


def _get_object_tag(value):
    try:
        return str(js.Object.prototype.toString.call(value))
    except Exception:
        return ''


def _is_js_function(value):
    if isinstance(
        value, (ModelObjectProxy, LiveDictProxy, LiveMapProxy, LiveListProxy)
    ):
        return False
    if isinstance(value, pyodide.ffi.JsProxy):
        try:
            return str(getattr(value, 'typeof', '')) == 'function'
        except Exception:
            return _get_object_tag(value) in (
                '[object Function]',
                '[object AsyncFunction]',
            )
    return callable(value)


def _is_plain_python_json_value(value):
    if value is None or isinstance(value, (str, int, float, bool)):
        return True
    if isinstance(value, dict):
        return all(
            isinstance(key, str) and _is_plain_python_json_value(item)
            for key, item in value.items()
        )
    if isinstance(value, (list, tuple)):
        return all(_is_plain_python_json_value(item) for item in value)
    return False


def _js_proxy_to_py_dict(value):
    candidates = []

    to_py = getattr(value, 'to_py', None)
    if to_py is not None:
        try:
            converted = to_py()
            if isinstance(converted, dict) and _is_plain_python_json_value(
                converted
            ):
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
        keys = js.Object.keys(value).to_py()
        copied = {}
        for key in keys:
            item = _js_get(value, key)
            if _is_js_null_or_undefined(item):
                copied[key] = None
                continue
            nested = (
                _js_proxy_to_py_dict(item)
                if (_is_js_proxy_value(item) or _is_plain_js_object(item))
                and not _is_js_array(item)
                and not _is_js_function(item)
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

    nonempty = [candidate for candidate in candidates if candidate]
    if nonempty:
        return max(nonempty, key=len)
    if candidates:
        return candidates[0]
    return None


def _is_js_array(value):
    try:
        if bool(js.Array.isArray(value)):
            return True
    except Exception:
        pass

    if _get_object_tag(value) == '[object Array]':
        return True

    return _get_constructor_name(value) == 'Array'


_PLAIN_JS_OBJECT_CONSTRUCTORS = frozenset(
    {'', 'Object', 'Proxy', 'LiveMutableProxy'}
)


def _is_js_proxy_value(value):
    try:
        if isinstance(value, pyodide.ffi.JsProxy):
            return True
    except TypeError:
        pass
    return False


def _is_python_scalar_or_container(value):
    return value is None or isinstance(
        value, (str, int, float, bool, dict, list, tuple, bytes)
    )


def _is_plain_js_object(value):
    if isinstance(
        value, (ModelObjectProxy, LiveDictProxy, LiveMapProxy, LiveListProxy)
    ):
        return False
    if _is_python_scalar_or_container(value):
        return False
    if _is_js_array(value):
        return False
    if _is_js_map(value):
        return False
    if _is_js_function(value):
        return False

    if _infer_model_class_name(value) in _DICT_LIKE_FIELDS_BY_CLASS:
        return False
    constructor_name = _get_constructor_name(value)
    if constructor_name not in _PLAIN_JS_OBJECT_CONSTRUCTORS:
        if _get_object_tag(value) != '[object Object]':
            return False

    try:
        js.Object.keys(value)
        return True
    except Exception:
        return False


def _is_js_map(value):
    if _is_python_scalar_or_container(value):
        return False
    if _get_constructor_name(value) == 'Map':
        return True
    return _get_object_tag(value) == '[object Map]'


def _unwrap_py_value(value):
    if isinstance(value, ModelObjectProxy):
        return value._js_obj
    if isinstance(value, LiveDictProxy):
        return value._js_obj
    if isinstance(value, LiveMapProxy):
        return value._js_map
    if isinstance(value, LiveListProxy):
        return value._js_array
    if isinstance(value, (dict, list, tuple)):
        return pyodide.ffi.to_js(
            _unwrap_nested_proxies(value),
            dict_converter=js.Object.fromEntries,
        )
    return value


def _unwrap_nested_proxies(value):
    # to_js cannot convert our proxy classes, so swap in their JS objects
    # (for example a to_py() list that holds model objects).
    if isinstance(value, dict):
        return {key: _unwrap_nested_proxies(item) for key, item in value.items()}
    if isinstance(value, (list, tuple)):
        return [_unwrap_nested_proxies(item) for item in value]
    if isinstance(
        value, (ModelObjectProxy, LiveDictProxy, LiveMapProxy, LiveListProxy)
    ):
        return _unwrap_py_value(value)
    return value


def _materialize_py_value(value):
    if isinstance(value, LiveDictProxy):
        return value.to_py()
    if isinstance(value, LiveMapProxy):
        return value.to_py()
    if isinstance(value, LiveListProxy):
        return value.to_py()
    if isinstance(value, ModelObjectProxy):
        return value
    if _is_js_map(value) or _is_plain_js_object(value):
        wrapped = _wrap_js_value(value)
        if wrapped is not value and hasattr(wrapped, 'to_py'):
            return wrapped.to_py()
    return value


def _js_get(target, key):
    return js.Reflect.get(target, key)


def _js_set(target, key, value):
    js.Reflect.set(target, key, value)


def _js_has_property(target, key):
    try:
        return bool(js.Reflect.has(target, key))
    except Exception:
        try:
            return bool(
                js.Object.prototype.hasOwnProperty.call(target, key)
            )
        except Exception:
            return False


def _is_mapping_assignment_value(value):
    if isinstance(value, (LiveDictProxy, LiveMapProxy, ModelObjectProxy)):
        return True
    if isinstance(value, MutableMapping):
        return True
    if isinstance(value, pyodide.ffi.JsProxy) and (
        _is_plain_js_object(value) or _is_js_map(value)
    ):
        return True
    return False


# Glyph Data catalog records never change while the editor runs, so each
# one is converted to a dict once. Callers get a copy they may change.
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
    if _is_js_null_or_undefined(value):
        return None

    if isinstance(value, (ModelObjectProxy, LiveDictProxy, LiveMapProxy, LiveListProxy)):
        return value

    if _is_js_array(value):
        return LiveListProxy(value)

    constructor_name = _infer_model_class_name(value)
    owner = owner_class_name or constructor_name
    dict_fields = _DICT_LIKE_FIELDS_BY_CLASS.get(owner, set())
    wrap_object_fields = _WRAPPED_OBJECT_FIELDS_BY_CLASS.get(owner, set())
    force_dict_wrap = bool(attr_name) and attr_name in dict_fields
    snapshot_object = bool(attr_name) and (
        attr_name in _SNAPSHOT_OBJECT_ATTRS or attr_name in wrap_object_fields
    )

    if snapshot_object and not _is_python_scalar_or_container(value):
        converted = (
            _glyph_data_dict(value)
            if attr_name == 'glyphData'
            else _js_proxy_to_py_dict(value)
        )
        if converted is not None:
            return converted

    if constructor_name in _DICT_LIKE_FIELDS_BY_CLASS:
        return ModelObjectProxy(value)

    if _is_js_map(value):
        return LiveMapProxy(value)

    if force_dict_wrap or _is_plain_js_object(value):
        norm = (
            _normalize_kerning_key
            if owner == 'Station' and attr_name in ('kerning', 'kerning_rtl')
            else None
        )
        return LiveDictProxy(value, normalize_key=norm)

    return value


def _unwrap_drawing_selection_value(value):
    if value is None:
        items = []
    elif isinstance(value, DrawingSelectionProxy):
        items = [item for item in value]
    elif isinstance(value, LiveListProxy):
        items = [value[i] for i in range(len(value))]
    elif isinstance(value, pyodide.ffi.JsProxy) and _is_js_array(value):
        return value
    elif isinstance(value, (list, tuple)):
        items = list(value)
    else:
        items = [value]

    return pyodide.ffi.to_js(
        [_unwrap_py_value(item) for item in items],
        dict_converter=js.Object.fromEntries,
    )


def _normalize_kerning_key(key):
    if isinstance(key, tuple) and len(key) == 2:
        return f'{key[0]}:{key[1]}'
    return str(key)


class LiveDictProxy(MutableMapping):
    def __init__(self, js_obj, normalize_key=None):
        object.__setattr__(self, '_js_obj', js_obj)
        object.__setattr__(self, '_normalize_key', normalize_key)

    def _norm(self, key):
        norm = object.__getattribute__(self, '_normalize_key')
        return norm(key) if norm is not None else str(key)

    def _is_attr_key(self, name):
        return isinstance(name, str) and name.isidentifier() and not iskeyword(name)

    def __getitem__(self, key):
        key_string = self._norm(key)
        if not _js_has_property(self._js_obj, key_string):
            raise KeyError(key)
        return _wrap_js_value(_js_get(self._js_obj, key_string))

    def __setitem__(self, key, value):
        key_string = self._norm(key)

        key_exists = bool(
            js.Object.prototype.hasOwnProperty.call(self._js_obj, key_string)
        )
        if key_exists:
            existing = _js_get(self._js_obj, key_string)
            if _is_plain_js_object(existing) and not _is_mapping_assignment_value(value):
                value_type = type(value).__name__
                raise TypeError(
                    f"Cannot overwrite dictionary entry '{key_string}' with non-dictionary value ({value_type}). "
                    f"Use '{key_string}[\"dflt\"] = ...' for language values, or assign a full mapping like "
                    f"{key_string} = {{\"dflt\": ...}}."
                )

        _js_set(self._js_obj, key_string, _unwrap_py_value(value))

    def __delitem__(self, key):
        key_string = self._norm(key)
        if not bool(js.Object.prototype.hasOwnProperty.call(self._js_obj, key_string)):
            raise KeyError(key)
        js.Reflect.deleteProperty(self._js_obj, key_string)

    def __contains__(self, key):
        return _js_has_property(self._js_obj, self._norm(key))

    def __or__(self, other):
        if isinstance(other, (dict, MutableMapping)):
            out = self.to_py()
            out.update(other)
            return out
        return NotImplemented

    def __ror__(self, other):
        if isinstance(other, (dict, MutableMapping)):
            out = dict(other)
            out.update(self.to_py())
            return out
        return NotImplemented

    def __iter__(self):
        keys = js.Object.keys(self._js_obj).to_py()
        return iter(keys)

    def __len__(self):
        return int(js.Object.keys(self._js_obj).length)

    def to_py(self):
        return {
            key: _materialize_py_value(self[key])
            for key in js.Object.keys(self._js_obj).to_py()
        }

    def as_dict(self):
        return self.to_py()

    def __repr__(self):
        return repr(self.to_py())

    def __str__(self):
        return self.__repr__()

    def __getattr__(self, name):
        if self._is_attr_key(name):
            try:
                return self[name]
            except KeyError as error:
                raise AttributeError(name) from error
        raise AttributeError(name)

    def __setattr__(self, name, value):
        if name.startswith('_'):
            object.__setattr__(self, name, value)
            return
        if self._is_attr_key(name):
            self[name] = value
            return
        object.__setattr__(self, name, value)

    def __delattr__(self, name):
        if self._is_attr_key(name):
            try:
                del self[name]
                return
            except KeyError as error:
                raise AttributeError(name) from error
        object.__delattr__(self, name)


class LiveMapProxy(MutableMapping):
    def __init__(self, js_map):
        object.__setattr__(self, '_js_map', js_map)

    def _is_attr_key(self, name):
        return isinstance(name, str) and name.isidentifier() and not iskeyword(name)

    def __getitem__(self, key):
        if not bool(self._js_map.has(key)):
            raise KeyError(key)
        return _wrap_js_value(self._js_map.get(key))

    def __setitem__(self, key, value):
        key_exists = bool(self._js_map.has(key))
        if key_exists:
            existing = self._js_map.get(key)
            if (_is_plain_js_object(existing) or _is_js_map(existing)) and not _is_mapping_assignment_value(value):
                value_type = type(value).__name__
                raise TypeError(
                    f"Cannot overwrite dictionary entry '{key}' with non-dictionary value ({value_type}). "
                    f"Use '{key}[\"dflt\"] = ...' for language values, or assign a full mapping like "
                    f"{key} = {{\"dflt\": ...}}."
                )

        self._js_map.set(key, _unwrap_py_value(value))

    def __delitem__(self, key):
        if not bool(self._js_map.delete(key)):
            raise KeyError(key)

    def __iter__(self):
        keys = getattr(js.Array, 'from')(self._js_map.keys()).to_py()
        return iter(keys)

    def __len__(self):
        return int(self._js_map.size)

    def to_py(self):
        return {key: _materialize_py_value(self[key]) for key in self}

    def as_dict(self):
        return self.to_py()

    def __repr__(self):
        return repr(self.to_py())

    def __str__(self):
        return self.__repr__()

    def __getattr__(self, name):
        if self._is_attr_key(name):
            try:
                return self[name]
            except KeyError as error:
                raise AttributeError(name) from error
        raise AttributeError(name)

    def __setattr__(self, name, value):
        if name.startswith('_'):
            object.__setattr__(self, name, value)
            return
        if self._is_attr_key(name):
            self[name] = value
            return
        object.__setattr__(self, name, value)

    def __delattr__(self, name):
        if self._is_attr_key(name):
            try:
                del self[name]
                return
            except KeyError as error:
                raise AttributeError(name) from error
        object.__delattr__(self, name)


class LiveListProxy(MutableSequence):
    def __init__(self, js_array):
        self._js_array = js_array

    def __len__(self):
        return int(self._js_array.length)

    def __getitem__(self, index):
        if isinstance(index, slice):
            start, stop, step = index.indices(len(self))
            return [self[i] for i in range(start, stop, step)]
        return _wrap_js_value(_js_get(self._js_array, index))

    def __setitem__(self, index, value):
        if isinstance(index, slice):
            raise TypeError('Slice assignment is not supported')
        _js_set(self._js_array, index, _unwrap_py_value(value))

    def __delitem__(self, index):
        self._js_array.splice(index, 1)

    def insert(self, index, value):
        self._js_array.splice(index, 0, _unwrap_py_value(value))

    def __iter__(self):
        for i in range(len(self)):
            yield self[i]

    def to_py(self):
        return [_materialize_py_value(item) for item in self]

    def __repr__(self):
        return repr(self.to_py())

    def __str__(self):
        return self.__repr__()


class GlyphListProxy(LiveListProxy):
    """Live glyph collection supporting `font.glyphs["a"]`, `"a" in font.glyphs`, and `.get()`."""

    def __init__(self, js_array, font_js_obj):
        super().__init__(js_array)
        self._font_js_obj = font_js_obj

    def __getitem__(self, index):
        if isinstance(index, str):
            found = self._font_js_obj.findGlyph(index)
            if found is None or _is_js_null_or_undefined(found):
                raise KeyError(index)
            return _wrap_js_value(found)
        return super().__getitem__(index)

    def __contains__(self, item):
        if isinstance(item, str):
            found = self._font_js_obj.findGlyph(item)
            return found is not None and not _is_js_null_or_undefined(found)
        return any(g == item for g in self)

    def get(self, name, default=None):
        found = self._font_js_obj.findGlyph(str(name))
        if found is None or _is_js_null_or_undefined(found):
            return default
        return _wrap_js_value(found)


class DeletableListProxy(LiveListProxy):
    """Live sequence routing `del seq[i]` and `seq.pop(i)` to an owner removal method."""

    def __init__(self, js_array, delete_fn):
        super().__init__(js_array)
        self._delete_fn = delete_fn

    def __delitem__(self, index):
        n = len(self)
        idx = index if index >= 0 else n + index
        if idx < 0 or idx >= n:
            raise IndexError(index)
        self._delete_fn(idx)

    def pop(self, index=-1):
        n = len(self)
        idx = index if index >= 0 else n + index
        if idx < 0 or idx >= n:
            raise IndexError(index)
        item = self[idx]
        self._delete_fn(idx)
        return item


class DrawingSelectionProxy:
    def __init__(self, drawing_js_obj):
        self._drawing_js_obj = drawing_js_obj

    def _get_selection(self):
        getter = getattr(self._drawing_js_obj, '_getSelectionSnapshotForPython', None)
        if getter is not None:
            return getter()
        return getattr(self._drawing_js_obj, 'selection')

    def _replace(self, items):
        setter = getattr(self._drawing_js_obj, '_setSelectionFromPython', None)
        unwrapped_items = _unwrap_drawing_selection_value(items)
        if setter is not None:
            setter(unwrapped_items)
            return
        setattr(self._drawing_js_obj, 'selection', unwrapped_items)

    def __len__(self):
        return int(self._get_selection().length)

    def __getitem__(self, index):
        selection = self._get_selection()
        if isinstance(index, slice):
            start, stop, step = index.indices(len(self))
            return [self[i] for i in range(start, stop, step)]
        return _wrap_js_value(_js_get(selection, index))

    def __setitem__(self, index, value):
        current = self[:]
        if isinstance(index, slice):
            current[index] = list(value)
        else:
            current[index] = value
        self._replace(current)

    def __iter__(self):
        for i in range(len(self)):
            yield self[i]

    def __delitem__(self, index):
        current = self[:]
        del current[index]
        self._replace(current)

    def insert(self, index, value):
        current = self[:]
        current.insert(index, value)
        self._replace(current)

    def append(self, value):
        self.insert(len(self), value)

    def extend(self, values):
        current = self[:]
        current.extend(list(values))
        self._replace(current)

    def clear(self):
        self._replace([])

    def pop(self, index=-1):
        current = self[:]
        value = current.pop(index)
        self._replace(current)
        return value

    def remove(self, value):
        current = self[:]
        for index, item in enumerate(current):
            same_object = (
                item is value
                or (
                    isinstance(item, ModelObjectProxy)
                    and isinstance(value, ModelObjectProxy)
                    and item._js_obj is value._js_obj
                )
            )
            if same_object:
                del current[index]
                self._replace(current)
                return
        raise ValueError('DrawingSelectionProxy.remove(x): x not in selection')

    def to_py(self):
        return list(self)

    def __repr__(self):
        return repr(list(self))

    def __str__(self):
        return self.__repr__()


class ModelObjectProxy:
    def __init__(self, js_obj):
        object.__setattr__(self, '_js_obj', js_obj)

    def __getattr__(self, name):
        owner_class_name = _infer_model_class_name(self._js_obj)
        if owner_class_name == 'Drawing' and name == 'selection':
            return DrawingSelectionProxy(self._js_obj)

        if owner_class_name == 'Font' and name == 'glyphs':
            return GlyphListProxy(getattr(self._js_obj, 'glyphs'), self._js_obj)

        if owner_class_name == 'Path' and name == 'nodes':
            return DeletableListProxy(
                getattr(self._js_obj, 'nodes'),
                lambda idx: self._js_obj.removeNode(idx),
            )

        if owner_class_name == 'Drawing' and name == 'anchors':
            return DeletableListProxy(
                getattr(self._js_obj, 'anchors'),
                lambda idx: self._js_obj.removeAnchor(idx),
            )

        if owner_class_name == 'Drawing' and name == 'shapes':
            return DeletableListProxy(
                getattr(self._js_obj, 'shapes'),
                lambda idx: self._js_obj.removeShape(idx),
            )

        if owner_class_name == 'Glyph' and name == 'anchors':
            try:
                raw_anchors = getattr(self._js_obj, 'anchors', None)
            except AttributeError:
                raw_anchors = None
            if raw_anchors is not None and not _is_js_null_or_undefined(
                raw_anchors
            ):
                return _wrap_js_value(raw_anchors, owner_class_name, name)

            drawings = _wrap_js_value(
                getattr(self._js_obj, 'drawings', None), 'Glyph', 'drawings'
            )
            collected = []
            if drawings:
                for drawing in drawings:
                    drawing_anchors = getattr(drawing, 'anchors', None)
                    if drawing_anchors:
                        collected.extend(list(drawing_anchors))
            return collected

        raw = getattr(self._js_obj, name)
        if _is_js_function(raw):
            def method(*args, **kwargs):
                if kwargs:
                    raise TypeError('Keyword arguments are not supported')
                unwrapped = [_unwrap_py_value(arg) for arg in args]
                result = raw(*unwrapped)
                return _wrap_js_value(result)

            return method
        return _wrap_js_value(raw, owner_class_name, name)

    def __setattr__(self, name, value):
        owner_class_name = _infer_model_class_name(self._js_obj)
        if owner_class_name == 'Drawing' and name == 'selection':
            setattr(self._js_obj, name, _unwrap_drawing_selection_value(value))
            return

        dict_fields = _DICT_LIKE_FIELDS_BY_CLASS.get(owner_class_name, set())
        if name in dict_fields and not _is_mapping_assignment_value(value):
            value_type = type(value).__name__
            raise TypeError(
                f"Cannot assign non-dictionary value ({value_type}) to dict-like field "
                f"'{owner_class_name}.{name}'. Use key assignment (e.g. {name}[\"dflt\"] = ...), "
                f"or assign a full mapping."
            )
        setattr(self._js_obj, name, _unwrap_py_value(value))

    def _identity_key(self):
        cls = _infer_model_class_name(self._js_obj)
        if cls == 'Font':
            return ('Font', id(self._js_obj))
        if cls == 'Glyph':
            return ('Glyph', str(getattr(self._js_obj, 'name', '')))
        if cls in ('Station', 'Instance', 'Drawing'):
            return (cls, str(getattr(self._js_obj, 'id', '')))
        if cls == 'Axis':
            return ('Axis', str(getattr(self._js_obj, 'tag', '')))
        if cls == 'FeatureVariationGlyph':
            return (
                'FeatureVariationGlyph',
                str(getattr(self._js_obj, 'name', '')),
                str(getattr(self._js_obj, 'id', '')),
            )
        obj_id = getattr(self._js_obj, 'id', None)
        if isinstance(obj_id, str) and obj_id:
            return (cls, obj_id)
        idx = getattr(self._js_obj, '_index', None)
        return (cls, idx, self.__repr__())

    def __eq__(self, other):
        if not isinstance(other, ModelObjectProxy):
            return False
        if self._js_obj == other._js_obj:
            return True
        return self._identity_key() == other._identity_key()

    def __hash__(self):
        return hash(self._identity_key())

    def __len__(self):
        if _infer_model_class_name(self._js_obj) == 'Path':
            return len(self.nodes)
        raise TypeError(f"object of type '{_infer_model_class_name(self._js_obj)}' has no len()")

    def __iter__(self):
        if _infer_model_class_name(self._js_obj) == 'Path':
            return iter(self.nodes)
        raise TypeError(f"'{_infer_model_class_name(self._js_obj)}' object is not iterable")

    def __contains__(self, item):
        if _infer_model_class_name(self._js_obj) == 'Path':
            return item in self.nodes
        raise TypeError(f"argument of type '{_infer_model_class_name(self._js_obj)}' is not iterable")

    def __getitem__(self, key):
        owner_class_name = _infer_model_class_name(self._js_obj)
        if owner_class_name == 'Path' and isinstance(key, (int, slice)):
            return self.nodes[key]
        if owner_class_name == 'Drawing' and key == 'selection':
            return DrawingSelectionProxy(self._js_obj)

        attr_name = key if isinstance(key, str) else None
        return _wrap_js_value(_js_get(self._js_obj, key), owner_class_name, attr_name)

    def __setitem__(self, key, value):
        if isinstance(key, str):
            self.__setattr__(key, value)
            return
        _js_set(self._js_obj, key, _unwrap_py_value(value))

    def __str__(self):
        return self.__repr__()

    def __repr__(self):
        try:
            text = str(self._js_obj.toString())
            if text and text != '[object Object]':
                return text
        except Exception:
            pass
        class_name = _infer_model_class_name(self._js_obj)
        return f'<{class_name}>'


def _cp_get_host_object():
    if hasattr(js, 'window') and type(js.window) is not pyodide.ffi.JsNull:
        return js.window
    return js.self


def _cp_classify_filter_glyphs(glyphs, classify_fn, candidate_fn=None):
    """Classify a JS glyph list in one Python pass.

    Each glyph is wrapped with the live object model. Returns a dict of
    glyph name → classify_glyph result (or False when is_candidate rejects).
    """
    if not callable(classify_fn):
        raise ValueError('Missing classify_glyph(glyph).')

    results = {}
    for glyph in glyphs:
        wrapped = _as_model_proxy(glyph)
        name = getattr(wrapped, 'name', None)
        if not name:
            continue
        name = str(name)
        if candidate_fn is not None and candidate_fn(wrapped) is False:
            results[name] = False
            continue
        results[name] = classify_fn(wrapped)
    return results


def _cp_get_active_outline_editor():
    host = _cp_get_host_object()
    glyph_canvas = getattr(host, 'glyphCanvas', None)
    if _is_js_null_or_undefined(glyph_canvas):
        raise RuntimeError('Glyph canvas is not available')

    outline_editor = getattr(glyph_canvas, 'outlineEditor', None)
    if _is_js_null_or_undefined(outline_editor) or not bool(outline_editor.active):
        raise RuntimeError('No glyph is currently active in editing mode')

    return outline_editor


def _cp_get_active_stack_entry():
    outline_editor = _cp_get_active_outline_editor()
    parsed_stack = outline_editor.parseGlyphStack()
    if int(parsed_stack.length) == 0:
        raise RuntimeError('Active glyph stack is empty')

    return parsed_stack[int(parsed_stack.length) - 1]


def _cp_get_active_glyph_and_drawing_ids():
    stack_entry = _cp_get_active_stack_entry()

    glyph_name = str(stack_entry.glyphName)
    if not glyph_name or glyph_name == 'undefined':
        raise RuntimeError('Active glyph is not available')

    drawing_id = str(stack_entry.layerId)
    if not drawing_id or drawing_id == 'undefined':
        raise RuntimeError('Active drawing is not available')

    return glyph_name, drawing_id


def Font():
    """
    Get the currently active font.

    Returns:
        Font: The currently active context Font object

    Raises:
        RuntimeError: If no font is currently open

    Example:
        >>> font = Font()
        >>> print(font.info.familyName)
    """
    host = _cp_get_host_object()
    if type(host.currentFontModel) is pyodide.ffi.JsNull:
        raise RuntimeError("No font is currently open")
    return _as_model_proxy(host.currentFontModel)


def OtherFonts():
    """
    Get the fonts open in Counterpunch's other windows.

    Every font opens in its own window. This returns the fonts of the other
    windows, not the one the script runs in (that is ``Font()``). Changes to
    them work like changes to ``Font()``: each window records them in its own
    undo history, saves them with its font and recompiles.

    Fonts opened outside Counterpunch's launcher (for example a window the
    browser restored on its own) are not linked and are missing here until
    they are opened again from the launcher.

    Returns:
        list[Font]: The other open fonts; empty when no other font is open

    Example:
        >>> for font in OtherFonts():
        ...     print(font.info.familyName, len(font.glyphs))
    """
    host = _cp_get_host_object()
    get_models = getattr(host, "counterpunchOtherFontModels", None)
    if get_models is None or type(get_models) is pyodide.ffi.JsNull:
        return []
    return [_as_model_proxy(model) for model in get_models()]


def Glyph():
    """
    Get the currently active glyph in outline editing mode.

    Returns:
        Glyph: The live Glyph object from the current font model

    Raises:
        RuntimeError: If outline editing is inactive or the glyph cannot be resolved
    """
    glyph_name, _drawing_id = _cp_get_active_glyph_and_drawing_ids()
    glyph = Font().findGlyph(glyph_name)
    if glyph is None:
        raise RuntimeError(f'Active glyph "{glyph_name}" is not available')
    return _as_model_proxy(glyph)


def Drawing():
    """
    Get the currently active drawing in outline editing mode.

    Returns:
        Drawing: The live Drawing object from the current font model

    Raises:
        RuntimeError: If outline editing is inactive or the drawing cannot be resolved
    """
    glyph_name, drawing_id = _cp_get_active_glyph_and_drawing_ids()
    glyph = Font().findGlyph(glyph_name)
    if glyph is None:
        raise RuntimeError(f'Active glyph "{glyph_name}" is not available')

    for drawing in glyph.drawings:
        if drawing.id == drawing_id:
            return drawing

    raise RuntimeError(
        f'Active drawing "{drawing_id}" on glyph "{glyph_name}" is not available'
    )


def Station():
    """
    Get the currently selected station.

    In outline editing mode, the station is resolved from the active drawing and
    returned only when that drawing sits at a station. In text mode, the
    selected station is resolved from the text-run editor's selected station ID.

    Returns:
        Station | None: The selected live Station object, or None when the
        current location is not a station.

    Raises:
        RuntimeError: If no font is currently open, or if outline editing is
        active but the active glyph/drawing cannot be resolved.
    """
    host = _cp_get_host_object()
    glyph_canvas = getattr(host, 'glyphCanvas', None)
    outline_editor = getattr(glyph_canvas, 'outlineEditor', None)

    if not _is_js_null_or_undefined(outline_editor) and bool(outline_editor.active):
        drawing = Drawing()
        return drawing.getStation()

    text_run_editor = getattr(glyph_canvas, 'textRunEditor', None)
    if _is_js_null_or_undefined(text_run_editor):
        return None

    selected_station_id = getattr(text_run_editor, 'selectedStationId', None)
    if _is_js_null_or_undefined(selected_station_id) or selected_station_id is None:
        return None

    selected_station_id = str(selected_station_id)
    if not selected_station_id or selected_station_id == 'undefined':
        return None

    return Font().findStation(selected_station_id)


def Context():
    host = _cp_get_host_object()
    if not hasattr(host, 'sharedPluginContext'):
        return {}
    if _is_js_null_or_undefined(host.sharedPluginContext):
        return {}
    return _wrap_js_value(host.sharedPluginContext)


def SetContextPatch(patch):
    host = _cp_get_host_object()
    if hasattr(host, 'setPendingContextPatch'):
        host.setPendingContextPatch(_unwrap_py_value(patch))


def Notification(title, body=''):
    """Show an OS system notification.

    The first call may ask the browser for notification permission.
    Use this for a requested action finishing, not as automatic
    confirmation of routine edits.
    """
    host = _cp_get_host_object()
    if host is None or not hasattr(host, 'showSystemNotification'):
        raise RuntimeError('System notifications are not available')

    title_text = '' if title is None else str(title)
    body_text = '' if body is None else str(body)
    host.showSystemNotification(title_text, body_text)


_CP_COMPILE_FILTERS = {}
_CP_COMPILE_FILTER_GROUP = 'counterpunch_compilefilter_plugins'


def _cp_compile_filters_discover():
    """Load CompileFilter entry points and return their hook flags as JSON."""
    import sys
    from importlib.metadata import entry_points

    if sys.version_info >= (3, 10):
        found = entry_points(group=_CP_COMPILE_FILTER_GROUP)
    else:
        found = entry_points().get(_CP_COMPILE_FILTER_GROUP, [])

    described = []
    for entry in found:
        instance = entry.load()()
        plugin_id = getattr(instance, 'id', entry.name)
        _CP_COMPILE_FILTERS[plugin_id] = instance
        described.append({
            'id': plugin_id,
            'name': str(getattr(instance, 'name', '') or plugin_id),
            'description': str(getattr(instance, 'description', '') or ''),
            'hasDrawing': callable(getattr(instance, 'filter_drawing_json', None)),
            'hasPropagated': callable(
                getattr(instance, 'filter_drawing_json_propagated_anchors', None)
            ),
            'hasFont': callable(getattr(instance, 'filter_font_json', None)),
            'hasSetup': callable(getattr(instance, 'setup', None)),
            'hasTakedown': callable(getattr(instance, 'takedown', None)),
            'hasGuide': callable(getattr(instance, 'onGuideChange', None)),
        })
    return json.dumps(described)


def _cp_active_compile_filter_ids(stored):
    """Ids of compile-filter records stored with ``active: true``."""
    ids = []
    try:
        items = list(stored or [])
    except Exception:
        return ids
    for item in items:
        record = _materialize_py_value(item)
        if not isinstance(record, dict):
            continue
        plugin_id = record.get('id')
        if (
            isinstance(plugin_id, str)
            and plugin_id
            and record.get('active') is True
        ):
            ids.append(plugin_id)
    return ids


def _cp_compile_filter_transient_anchors(glyph_name, drawing_id):
    font = Font()
    specific = getattr(font, 'format_specific', None)
    stored = []
    if specific is not None:
        try:
            stored = specific['com.counterpunch.compile-filters']
        except Exception:
            stored = []
    anchors = []
    for plugin_id in _cp_active_compile_filter_ids(stored):
        plugin = _CP_COMPILE_FILTERS.get(str(plugin_id))
        method = getattr(plugin, 'transientAnchors', None)
        if not callable(method):
            continue
        for anchor in method(font, glyph_name, drawing_id) or []:
            if isinstance(anchor, dict):
                anchors.append(anchor)
    return json.dumps(anchors)


def _cp_compile_filter_transient_anchor(change_json):
    font = Font()
    change = json.loads(change_json)
    plugin_id = change.get('pluginId')
    plugin = _CP_COMPILE_FILTERS.get(plugin_id)
    method = getattr(plugin, 'onTransientAnchorChange', None)
    if not callable(method):
        return json.dumps({"ok": False})
    result = method(font, change)
    if not isinstance(result, dict):
        return json.dumps({"ok": bool(result)})
    return json.dumps(result)


def _cp_compile_filter_setup(plugin_id):
    plugin = _CP_COMPILE_FILTERS.get(plugin_id)
    if plugin is None or not callable(getattr(plugin, 'setup', None)):
        return
    try:
        result = plugin.setup(Font())
        js.window.__cpCompileFilterSetupResult = json.dumps(result, default=str)
    except Exception:
        import traceback
        js.window.__cpCompileFilterError = traceback.format_exc()
        raise


def _cp_compile_filter_takedown(plugin_id):
    plugin = _CP_COMPILE_FILTERS.get(plugin_id)
    if plugin is None or not callable(getattr(plugin, 'takedown', None)):
        return
    plugin.takedown(Font())


def _cp_compile_filter_guide(plugin_id, change_json):
    plugin = _CP_COMPILE_FILTERS.get(plugin_id)
    if plugin is None or not callable(getattr(plugin, 'onGuideChange', None)):
        return False
    before = _materialize_py_value(
        Font().getPluginSetting(plugin_id, 'minimum_by_master')
    )
    plugin.onGuideChange(Font(), json.loads(change_json))
    after = _materialize_py_value(
        Font().getPluginSetting(plugin_id, 'minimum_by_master')
    )
    return json.dumps(before, default=str) != json.dumps(after, default=str)


def _cp_compile_filters_run(payload_json):
    """Run the JSON compile hooks. payload is {ids, font, drawings:[{glyphName, drawing}]}."""
    payload = json.loads(payload_json)
    plugins = [
        _CP_COMPILE_FILTERS[plugin_id]
        for plugin_id in payload.get('ids') or []
        if plugin_id in _CP_COMPILE_FILTERS
    ]
    font = payload.get('font') or {}
    replaced = {}
    needs_drawings = any(
        callable(getattr(plugin, 'filter_drawing_json', None))
        or callable(getattr(plugin, 'filter_drawing_json_propagated_anchors', None))
        for plugin in plugins
    )
    if needs_drawings:
        current_drawings = {
            f"{item['glyphName']}\x1f{item['drawing'].get('id') or ''}": item['drawing']
            for item in payload.get('drawings') or []
        }
        for item in payload.get('drawings') or []:
            glyph_name = item['glyphName']
            working = item['drawing']
            key = f"{glyph_name}\x1f{working.get('id') or ''}"
            for plugin in plugins:
                ctx = _cp_compile_filter_ctx(plugin, font, working)
                drawing_fn = getattr(plugin, 'filter_drawing_json', None)
                if callable(drawing_fn):
                    updated = drawing_fn(working, ctx)
                    if isinstance(updated, dict):
                        working = updated
                propagated = getattr(plugin, 'filter_drawing_json_propagated_anchors', None)
                if callable(propagated):
                    inherited = item.get('inherited') or {}
                    anchors = working.setdefault('anchors', [])
                    names = {anchor.get('name') for anchor in anchors}
                    for name, point in inherited.items():
                        if name not in names and isinstance(point, dict):
                            anchors.append({
                                'name': name,
                                'x': point.get('x'),
                                'y': point.get('y'),
                            })
                            names.add(name)
                    updated = propagated(working, ctx)
                    if isinstance(updated, dict):
                        working = updated
            replaced[key] = working
            current_drawings[key] = working

        # The font JSON is Babelfont data, so its glyphs keep their `layers` key.
        # `payload` was freshly parsed above, so mutating `font` in place avoids
        # a second full-font deep copy in WASM linear memory.
        compile_font = font
        for glyph in compile_font.get('glyphs') or []:
            drawings = []
            for drawing in glyph.get('layers') or []:
                key = f"{glyph.get('name')}\x1f{drawing.get('id') or ''}"
                drawings.append(current_drawings.get(key, drawing))
            glyph['layers'] = drawings
    else:
        compile_font = font

    chunks = []
    anchor_shifts = []
    for plugin in plugins:
        font_fn = getattr(plugin, 'filter_font_json', None)
        if not callable(font_fn):
            continue
        ctx = _cp_compile_filter_ctx(plugin, compile_font, {})
        result = font_fn(compile_font, ctx)
        if not isinstance(result, dict):
            continue
        if isinstance(result.get('features'), str):
            chunks.append(result['features'])
        for shift in result.get('anchorShifts') or []:
            if isinstance(shift, dict):
                anchor_shifts.append(shift)
    return json.dumps({
        'drawings': replaced,
        'features': '\n'.join(chunks),
        'anchorShifts': anchor_shifts,
    })


def _cp_plugin_settings_bag(format_specific):
    if not isinstance(format_specific, dict):
        return {}
    flat = format_specific.get('com.counterpunch.plugin-settings')
    if isinstance(flat, dict):
        return flat
    com = format_specific.get('com')
    if not isinstance(com, dict):
        return {}
    counterpunch = com.get('counterpunch')
    if not isinstance(counterpunch, dict):
        return {}
    nested = counterpunch.get('plugin-settings')
    return nested if isinstance(nested, dict) else {}


def _cp_compile_filter_ctx(plugin, font, drawing):
    station_ref = drawing.get('master') if isinstance(drawing, dict) else None
    station_id = station_ref.get('master') if isinstance(station_ref, dict) else None
    stations = font.get('masters') or []
    station = next((item for item in stations if item.get('id') == station_id), None)
    settings = _cp_plugin_settings_bag(font.get('format_specific') or {})
    values = (settings.get(getattr(plugin, 'id', ''), {}) or {}).get('values') or {}
    return {
        'station': station,
        'stationId': station_id,
        'axes': font.get('axes') or [],
        'settings': values,
    }

