"""Dynamic plugin contract harness. Prints PROBE lines, then one JSON report."""

import importlib.metadata
import inspect
import json
import os
import re
import sys
import traceback

_PLUGIN_ID = re.compile(
    r"^[a-z0-9]+(?:-[a-z0-9]+)*(?:\.[a-z0-9]+(?:-[a-z0-9]+)*){2,}$"
)


def _emit(kind, name):
    print(f"PROBE {kind} {name}", flush=True)


def _callable_arity(fn):
    try:
        sig = inspect.signature(fn)
    except (TypeError, ValueError):
        return None
    count = 0
    for param in sig.parameters.values():
        if param.kind in (
            inspect.Parameter.POSITIONAL_ONLY,
            inspect.Parameter.POSITIONAL_OR_KEYWORD,
        ):
            if param.default is inspect.Parameter.empty:
                count += 1
    return count


def _check_surface(instance, spec, report):
    missing = []
    for item in spec.get("required", []):
        if not hasattr(instance, item["name"]):
            missing.append(item["name"])
            continue
        value = getattr(instance, item["name"])
        if item["kind"] == "method" and not callable(value):
            missing.append(item["name"])
        elif item["kind"] == "method":
            arity = _callable_arity(value)
            if arity is not None and arity > item.get("arity", 0):
                report["failures"].append(
                    f"{item['name']} needs {arity} arguments, contract allows {item.get('arity', 0)}"
                )
    one_of = spec.get("oneOf") or []
    if one_of and not any(callable(getattr(instance, name, None)) for name in one_of):
        missing.append("one of " + ", ".join(one_of))
    if missing:
        report["failures"].append("missing " + ", ".join(missing))
    return not missing


def _check_claims(claims, known, report):
    """A skill's claims: a dict whose keys are defined in the contract.

    Every claim is a non-empty list of names matching the claim's pattern.
    Undefined keys are refused so the editor never meets a claim it cannot route.
    """
    if not isinstance(claims, dict) or not claims:
        report["failures"].append("claims must be a non-empty dict")
        return
    for key, values in claims.items():
        rule = known.get(key)
        if rule is None:
            report["failures"].append(
                f"claims key {key} is not defined; known keys: {', '.join(sorted(known))}"
            )
            continue
        if not isinstance(values, (list, tuple)) or not values:
            report["failures"].append(f"claims {key} must be a non-empty list")
            continue
        pattern = re.compile(rule.get("pattern") or r"^.+$")
        for value in values:
            if not isinstance(value, str) or not pattern.fullmatch(value):
                report["failures"].append(f"claims {key} has an invalid name {value!r}")


def _build_compilefilter_model_fixture(fixtures):
    """Build a lightweight official-API Font & Drawing fixture for Contract 3 probes."""

    class _SimpleNamespace:
        def __init__(self, **kwargs):
            for k, v in kwargs.items():
                setattr(self, k, v)

    class _Anchor:
        def __init__(self, name="", x=0.0, y=0.0):
            self.name = name
            self.x = float(x)
            self.y = float(y)

    class _Component:
        def __init__(self, reference="", transform=None):
            self.reference = reference
            self.transform = transform or [1.0, 0.0, 0.0, 1.0, 0.0, 0.0]

    class _Drawing:
        def __init__(self, data=None, station_id="station-0"):
            d = data if isinstance(data, dict) else {}
            self.id = str(d.get("id") or "drawing-0")
            self.width = float(d.get("width") or 500.0)
            self.is_background = bool(d.get("is_background", False))
            self.station = _SimpleNamespace(type="DefaultForMaster", master=station_id)
            self.location = dict(d.get("location") or {})
            self.anchors = [
                _Anchor(a.get("name", ""), a.get("x", 0.0), a.get("y", 0.0))
                for a in (d.get("anchors") or [])
                if isinstance(a, dict)
            ]
            self.components = []
            self.paths = []
            self.shapes = []
            self.guides = []
            self.format_specific = dict(d.get("format_specific") or {})
            self._plugin_settings = {}
            self.bounds = _SimpleNamespace(xMin=0.0, yMin=0.0, xMax=400.0, yMax=600.0)

        def computedAnchors(self):
            return {a.name: _SimpleNamespace(x=a.x, y=a.y) for a in self.anchors if a.name}

        def getPluginSetting(self, plugin_id, setting_id):
            return self._plugin_settings.get((plugin_id, setting_id))

        def setPluginSetting(self, plugin_id, setting_id, value):
            self._plugin_settings[(plugin_id, setting_id)] = value

        def addAnchor(self, name, x, y):
            a = _Anchor(name, x, y)
            self.anchors.append(a)
            return a

    class _Glyph:
        def __init__(self, data=None, station_id="station-0"):
            g = data if isinstance(data, dict) else {}
            self.name = str(g.get("name") or "A")
            self.exported = bool(g.get("exported", True))
            self.category = str(g.get("category") or "Base")
            self.codepoints = list(g.get("codepoints") or [])
            self.drawings = [
                _Drawing(layer, station_id=station_id)
                for layer in (g.get("layers") or [])
                if isinstance(layer, dict)
            ] or [_Drawing(station_id=station_id)]

        def findDrawingByStationId(self, station_id):
            for d in self.drawings:
                if getattr(d.station, "master", None) == station_id:
                    return d
            return None

    class _Station:
        def __init__(self, station_id="station-0", name="Regular", location=None):
            self.id = station_id
            self.name = name
            self.location = dict(location or {})
            self.guides = []
            self.kerning = {}
            self.metrics = {}

        def removeGuide(self, index):
            if 0 <= index < len(self.guides):
                self.guides.pop(index)

    class _Features:
        def __init__(self):
            self.features = []
            self.prefixes = {}
            self.classes = {}

    class _Font:
        def __init__(self, raw_glyphs):
            self.upm = 1000
            self.axes = []
            self.stations = [_Station()]
            self.instances = []
            self.features = _Features()
            self.format_specific = {}
            self._plugin_settings = {}
            self.glyphs = [_Glyph(g) for g in (raw_glyphs or []) if isinstance(g, dict)]
            if not self.glyphs:
                self.glyphs = [_Glyph({"name": "A", "codepoints": [65]})]

        def findGlyph(self, name):
            for g in self.glyphs:
                if g.name == name:
                    return g
            return None

        def getPluginSetting(self, plugin_id, setting_id):
            return self._plugin_settings.get((plugin_id, setting_id))

        def setPluginSetting(self, plugin_id, setting_id, value):
            self._plugin_settings[(plugin_id, setting_id)] = value

    font_obj = _Font(fixtures.get("glyphs") or [])
    drawing_obj = _Drawing(fixtures.get("drawing") or {})
    return font_obj, drawing_obj


def _probe(instance, spec, fixtures, report):
    kind = spec["type"]
    try:
        if kind == "canvas":
            _emit("start", "canvas.draw")
            drawing = fixtures["drawing"]
            ctx = {"calls": []}

            class Ctx:
                def __getattr__(self, name):
                    def fn(*args, **kwargs):
                        ctx["calls"].append(name)
                        return None
                    return fn

            if callable(getattr(instance, "draw_above", None)):
                instance.draw_above(drawing, Ctx())
            if callable(getattr(instance, "draw_below", None)):
                instance.draw_below(drawing, Ctx())
            if callable(getattr(instance, "get_ui_elements", None)):
                instance.get_ui_elements()
            _emit("done", "canvas.draw")
        elif kind == "glyphfilter":
            _emit("start", "glyphfilter.filter")
            instance.visible()
            instance.filter(fixtures["glyphs"])
            events = getattr(instance, "event_types", [])
            if not isinstance(events, (list, tuple)):
                report["failures"].append("event_types must be a list")
            _emit("done", "glyphfilter.filter")
        elif kind == "character_set":
            _emit("start", "character_set.metadata")
            meta = instance.metadata()
            if not isinstance(meta, dict):
                report["failures"].append("metadata() must return a dict")
            instance.characters([], [])
            instance.members_by_set([], [])
            _emit("done", "character_set.metadata")
        elif kind == "compilefilter":
            _emit("start", "compilefilter.filter")
            ctx = {"subset": None, "station": None, "stationId": None, "axes": [], "settings": {}}
            font_obj, drawing_obj = _build_compilefilter_model_fixture(fixtures)
            if callable(getattr(instance, "filter_drawing", None)):
                instance.filter_drawing(drawing_obj, font_obj, ctx)
            if callable(getattr(instance, "filter_font", None)):
                instance.filter_font(font_obj, ctx)
            _emit("done", "compilefilter.filter")
        elif kind == "composition":
            _emit("start", "composition.recipe")
            _check_claims(getattr(instance, "claims", None), spec.get("claims") or {}, report)
            instance.recipe(65, fixtures["lookups"])
            instance.anchors(65)
            _emit("done", "composition.recipe")
        elif kind == "feature":
            _emit("start", "feature.generate")
            instance.generate(fixtures["glyphs"])
            if not isinstance(getattr(instance, "EVENT_TYPES", None), (list, tuple)):
                report["failures"].append("EVENT_TYPES must be a list")
            if not isinstance(getattr(instance, "SETTINGS", None), (list, tuple, dict)):
                report["failures"].append("SETTINGS must be a list or dict")
            _emit("done", "feature.generate")
        elif kind == "font_destination":
            _emit("start", "font_destination.metadata")
            meta = instance.metadata()
            if not isinstance(meta, dict):
                report["failures"].append("metadata() must return a dict")
            else:
                dest = str(meta.get("destinationUrl") or "")
                origin = str(meta.get("targetOrigin") or "")
                if origin and not dest.startswith(origin):
                    report["failures"].append("destinationUrl origin must equal targetOrigin")
            _emit("done", "font_destination.metadata")
        else:
            report["failures"].append(f"unknown type {kind}")
    except Exception as exc:
        report["failures"].append(f"{kind} probe raised {exc}")
        report["trace"] = traceback.format_exc()[-4000:]


def run(manifest, contracts, fixtures):
    report = {
        "passed": False,
        "contractsSha256": contracts.get("sha256", ""),
        "checks": [],
        "failures": [],
    }
    by_type = {item["type"]: item for item in contracts["types"]}
    declared = manifest.get("plugins") or []
    if not declared:
        report["failures"].append("manifest has no plugins")
    for plugin in declared:
        plugin_id = str(plugin.get("pluginId") or "")
        if not _PLUGIN_ID.fullmatch(plugin_id):
            report["failures"].append(
                f"plugin id {plugin_id or '(missing)'} must be a reverse-domain name with at least three parts"
            )
            continue
        spec = by_type.get(plugin.get("type"))
        if not spec:
            report["failures"].append(f"unknown type {plugin.get('type')}")
            continue
        expected = f"{spec['type']}:v{spec['contract']}"
        if plugin.get("contract") != expected:
            supported = [f"{spec['type']}:v{n}" for n in spec["editorSupports"]]
            if plugin.get("contract") not in supported:
                report["failures"].append(
                    f"{plugin.get('pluginId')} contract {plugin.get('contract')} not in {supported}"
                )
                continue
        group = spec["group"]
        name = plugin.get("entryPoint")
        _emit("start", f"import {name}")
        try:
            matches = [
                entry
                for entry in importlib.metadata.entry_points(group=group)
                if entry.name == name
            ]
            if not matches:
                report["failures"].append(f"entry point {group}:{name} not installed")
                continue
            instance = matches[0].load()()
        except Exception as exc:
            report["failures"].append(f"import {name} failed: {exc}")
            continue
        _emit("done", f"import {name}")
        if _check_surface(instance, spec, report):
            _probe(instance, spec, fixtures, report)
        report["checks"].append({"pluginId": plugin.get("pluginId"), "type": spec["type"]})
    report["passed"] = not report["failures"]
    return report


def main():
    root = os.path.dirname(os.path.abspath(__file__))
    job_path = sys.argv[1] if len(sys.argv) > 1 else os.environ.get("PREFLIGHT_JOB")
    if not job_path:
        print(json.dumps({"passed": False, "failures": ["no job path"]}))
        return 2
    with open(job_path, "r", encoding="utf-8") as handle:
        job = json.load(handle)
    contracts_path = job.get("contractsPath") or os.path.join(root, "contracts.json")
    with open(contracts_path, "r", encoding="utf-8") as handle:
        contracts = json.load(handle)
    fixtures = {}
    fixture_dir = job.get("fixturesDir") or os.path.join(root, "fixtures")
    for name in ("drawing", "glyphs", "lookups"):
        with open(os.path.join(fixture_dir, f"{name}.json"), "r", encoding="utf-8") as handle:
            fixtures[name] = json.load(handle)
    report = run(job["manifest"], contracts, fixtures)
    print("REPORT " + json.dumps(report), flush=True)
    return 0 if report["passed"] else 1


if __name__ == "__main__":
    sys.exit(main())
