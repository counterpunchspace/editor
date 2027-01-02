#!/usr/bin/env python3
"""Opens and saves real font sources and compares the files by structure.

    font-roundtrip.py [--root DIR] [--sample FILE | --all | PATH…]
                      [--cases save,font,glyph,convert] [--jobs N] [--report FILE]

Works on copies. A Glyphs 2 file is always upgraded to version 3, so its
upgrade is checked by what it holds (glyphs, layers, nodes, components,
anchors, widths, kerning), and the cases below start from the upgraded file.
For each `.glyphs`, `.glyphspackage`, `.ufo` and
`.designspace`:

- save: saved whole under a new name, nothing may differ;
- font: the font's note changed and saved in place, only the note may differ;
- glyph: one drawing's width changed and saved in place, only that may differ;
- convert: a Glyphs file saved as a designspace and opened again. Every drawing
  has to come back: a UFO has no place for some of what it holds, such as the
  location of a free drawing, and must neither lose a drawing nor be unreadable.

What is known to differ, with the reason, is in `font-roundtrip-known.json`.
An entry for a loss names its `sources`, so that it can't hide another one.
Anything else fails the run. The default sample is `font-roundtrip-sample.txt`;
a line can end in ` | ` and the only cases to check. Its paths are relative to the root, a download of the Google Fonts sources
(`GF_SOURCES`, else `../../gfsources/sources`).
"""
import argparse
import collections
import concurrent.futures
import fnmatch
import hashlib
import json
import math
import os
import plistlib
import re
import shutil
import struct
import subprocess
import sys
import tempfile
import xml.etree.ElementTree as ET
from pathlib import Path

HERE = Path(__file__).resolve().parent
REPO = HERE.parent
FORMATS = (".glyphs", ".glyphspackage", ".ufo", ".designspace")
NOTE = "Counterpunch round trip"
WIDTH = 7

# ---------------------------------------------------------------- reading

TOKEN = re.compile(
    r'\s*(?://[^\n]*\n|/\*.*?\*/\s*)*(?:([{}()=;,])|"((?:[^"\\]|\\.)*)"|<([0-9a-fA-F\s]*)>|([^\s{}()=;,"<>]+))',
    re.S,
)
ESCAPE = re.compile(r"\\(?:U([0-9a-fA-F]{4})|([0-7]{1,3})|(.))", re.S)
SIMPLE = {"n": "\n", "t": "\t", "r": "\r", "a": "\a", "b": "\b", "f": "\f", "v": "\v"}


def unescape(text):
    if "\\" not in text:
        return text

    def one(m):
        if m.group(1):
            return chr(int(m.group(1), 16))
        if m.group(2):
            return chr(int(m.group(2), 8))
        return SIMPLE.get(m.group(3), m.group(3))

    out = ESCAPE.sub(one, text)
    # Two \U escapes may be the halves of one character.
    return out.encode("utf-16", "surrogatepass").decode("utf-16", "replace")


def read_openstep(text):
    """A Glyphs file: a property list in the old NeXT syntax, all strings."""
    if text.lstrip().startswith("<?xml"):
        return plistlib.loads(text.encode())
    match = TOKEN.match
    pos = 0

    def token():
        nonlocal pos
        m = match(text, pos)
        if not m:
            raise ValueError(f"not a property list at {pos}: {text[pos:pos + 40]!r}")
        pos = m.end()
        mark, quoted, data, bare = m.groups()
        if mark:
            return mark, None
        if quoted is not None:
            return "", unescape(quoted)
        if data is not None:
            return "", "<" + "".join(data.split()).lower() + ">"
        return "", bare

    def value(first):
        mark, content = first
        if mark == "":
            return content
        if mark == "{":
            out = {}
            while True:
                mark, key = token()
                if mark == "}":
                    return out
                if token()[0] != "=":
                    raise ValueError(f"expected = at {pos}")
                out[key] = value(token())
                if token()[0] != ";":
                    raise ValueError(f"expected ; at {pos}")
        if mark == "(":
            out = []
            while True:
                first = token()
                if first[0] == ")":
                    return out
                out.append(value(first))
                mark = token()[0]
                if mark == ")":
                    return out
                if mark != ",":
                    raise ValueError(f"expected , at {pos}")
        raise ValueError(f"unexpected {mark} at {pos}")

    return value(token())


def scalar(value):
    """Values that only differ in how they are written are equal."""
    if isinstance(value, bool):
        return str(int(value))
    if isinstance(value, (int, float)):
        # Fonts are kept in 32 bits, whose rounding can tip the last digit.
        if abs(value) < 1e6:
            value = struct.unpack("f", struct.pack("f", value))[0]
        return f"{value:.6g}" if abs(value) < 1e6 else repr(float(value))
    if isinstance(value, bytes):
        return "<" + value.hex() + ">"
    text = str(value)
    if re.fullmatch(r"[-+]?(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?", text):
        if (len(text) < 16 or "." in text) and not re.match(r"[-+]?0\d", text):
            return scalar(float(text))
    return text


def flatten(value, path, out):
    if isinstance(value, dict):
        if not value:
            out[path + "{}"] = ""
        for key, child in value.items():
            flatten(child, f"{path}/{key}", out)
    elif isinstance(value, (list, tuple)):
        if not value:
            out[path + "[]"] = ""
        for index, child in enumerate(value):
            name = index
            if isinstance(child, dict):
                # Things with a name of their own are compared by it.
                for key in ("glyphname", "layerId", "id"):
                    if isinstance(child.get(key), str):
                        name = child[key]
                        break
            flatten(child, f"{path}/[{name}]", out)
    else:
        out[path] = scalar(value)


def read_xml(text, out, prefix):
    """A `.glif` or `.designspace`: elements by place, plists as values."""

    def visit(element, path):
        for key, value in element.attrib.items():
            out[f"{path}@{key}"] = scalar(value)
        if element.tag == "lib":
            for child in element:
                blob = b'<plist version="1.0">' + ET.tostring(child) + b"</plist>"
                flatten(plistlib.loads(blob), path, out)
            return
        if element.text and element.text.strip():
            out[f"{path}#text"] = element.text.strip()
        counts = collections.Counter()
        for child in element:
            index = counts[child.tag]
            counts[child.tag] += 1
            visit(child, f"{path}/{child.tag}/[{index}]")
        if element.tag == "outline":
            return
        if not element.attrib and not len(element) and not (element.text or "").strip():
            out[path] = ""

    visit(ET.fromstring(text), prefix)


def read_ufo(path, out, prefix=""):
    path = Path(path)
    layers = [("public.default", "glyphs")]
    if (path / "layercontents.plist").exists():
        layers = plistlib.loads((path / "layercontents.plist").read_bytes())
    for name in ("metainfo", "fontinfo", "lib", "groups", "kerning"):
        file = path / f"{name}.plist"
        if file.exists():
            flatten(plistlib.loads(file.read_bytes()), f"{prefix}{name}", out)
    features = path / "features.fea"
    if features.exists():
        out[f"{prefix}features"] = features.read_text(errors="replace").strip()
    for layer, directory in layers:
        # The default layer is the one in `glyphs`, whatever it is called.
        layer = "public.default" if directory == "glyphs" else layer
        contents = plistlib.loads((path / directory / "contents.plist").read_bytes())
        info = path / directory / "layerinfo.plist"
        if info.exists():
            flatten(plistlib.loads(info.read_bytes()), f"{prefix}layer/{layer}/info", out)
        for glyph, file in contents.items():
            at = path / directory / file
            key = f"{prefix}layer/{layer}/[{glyph}]"
            out[key] = "" if at.exists() else "no file"
            if at.exists():
                read_xml(at.read_bytes(), out, key)


def package_glyphs(path):
    """The glyphs a package lists; other files in there aren't part of the font."""
    listed = set(read_openstep((path / "order.plist").read_text(encoding="utf-8")))
    files = sorted((path / "glyphs").glob("*.glyph"))
    glyphs = [read_openstep(file.read_text(encoding="utf-8")) for file in files]
    return [glyph for glyph in glyphs if glyph["glyphname"] in listed]


def read_font(path):
    """Every value in a font source, by its place in it."""
    path = Path(path)
    out = {}
    if path.suffix == ".glyphs":
        flatten(read_openstep(path.read_text(encoding="utf-8")), "", out)
    elif path.suffix == ".glyphspackage":
        for name in ("fontinfo", "order"):
            file = path / f"{name}.plist"
            if file.exists():
                flatten(read_openstep(file.read_text(encoding="utf-8")), name, out)
        flatten(package_glyphs(path), "glyphs", out)
    elif path.suffix == ".ufo":
        read_ufo(path, out)
    else:
        read_xml(path.read_bytes(), out, "designspace")
        for ufo in ufos_of(path):
            read_ufo(path.parent / ufo, out, f"{Path(ufo).name}:")
    return out


def ufos_of(designspace):
    found = []
    for source in ET.parse(designspace).getroot().iter("source"):
        name = source.get("filename")
        if name and name not in found:
            found.append(name)
    return found


# ------------------------------------------------------------- comparing


def pattern(path):
    """The kind of place: names and numbers in brackets don't matter."""
    path = re.sub(r"^[^/:]*\.ufo:", "", path)
    path = re.sub(r"^layer/(?!public\.default/)[^/]*(/[^/\[]+)*?/", "layer/*/", path)
    path = re.sub(r"/\[.*?\](?=/|@|#|$)", "/[]", path)
    # Below these, the names are the font's own.
    path = re.sub(r"(^|/)((?:vertK|k)erning[^/{]*|groups)/.*", r"\1\2/…", path)
    path = re.sub(r"^/(kerning-[a-z]+)/.*", r"/\1/…", path)
    path = re.sub(r"(layerOrderInGlyph)\..*", r"\1.…", path)
    return re.sub(r"(/lib/[^/]+)/.*", r"\1/…", path)


def differences(before, after):
    out = collections.defaultdict(list)
    for path in before.keys() | after.keys():
        old, new = before.get(path), after.get(path)
        if old == new:
            continue
        kind = "gone" if new is None else "new" if old is None else "changed"
        out[f"{kind} {pattern(path)}"].append((path, old, new))
    return out


def load_known():
    return json.loads((HERE / "font-roundtrip-known.json").read_text())


def reason_for(known, name, suffix, case, difference, examples):
    for entry in known:
        if not any(fnmatch.fnmatchcase(name, p) for p in entry.get("sources", ["*"])):
            continue
        if suffix not in entry.get("formats", FORMATS):
            continue
        if case not in entry.get("cases", (case,)):
            continue
        if not fnmatch.fnmatchcase(difference, entry["difference"].replace("[]", "[[]]")):
            continue
        # A known loss of one value says nothing about others.
        if "old" in entry and any(old not in entry["old"] for _, old, _ in examples):
            continue
        if "new" in entry and any(new not in entry["new"] for _, _, new in examples):
            continue
        return entry["reason"]
    return None


# ---------------------------------------------------------------- saving


def copy_source(source, folder):
    """Copies the source and what it refers to; returns the copy."""
    source = Path(source)
    if source.suffix != ".designspace":
        target = folder / source.name
        if source.is_dir():
            shutil.copytree(source, target)
        else:
            shutil.copy(source, target)
        return target
    parts = [source.parent] + [(source.parent / u).resolve() for u in ufos_of(source)]
    base = Path(os.path.commonpath([str(p.resolve()) for p in parts]))
    if len(parts) > 1 and base == parts[1]:
        base = base.parent
    for part in parts[1:]:
        if part.is_dir():
            shutil.copytree(part, folder / part.relative_to(base), dirs_exist_ok=True)
    target = folder / source.resolve().relative_to(base)
    target.parent.mkdir(parents=True, exist_ok=True)
    shutil.copy(source, target)
    return target


def matrix(transform):
    """A component's transform, whose parts can be given in several ways."""

    def times(m, n):
        (a, b, c, d), (e, f, g, h) = m, n
        return a * e + c * f, b * e + d * f, a * g + c * h, b * g + d * h

    angle = transform.get("rotation", 0)
    rotation = (math.cos(angle), math.sin(angle), -math.sin(angle), math.cos(angle))
    width, height = transform.get("scale", (1, 1))
    scale = (width, 0, 0, height)
    skew_x, skew_y = (math.tan(x) for x in transform.get("skew", (0, 0)))
    skew = (1, skew_y, skew_x, 1)
    parts = [rotation, scale, skew]
    if transform.get("order") == "Glyphs":
        parts = [skew, rotation, scale]
    linear = times(times(parts[0], parts[1]), parts[2])
    # The file has five decimals at least; adding 0 makes “-0” a “0”.
    return [round(x, 3) + 0 for x in (*linear, *transform.get("translation", (0, 0)))]


def guide_line(place):
    """A UFO keeps one coordinate of a horizontal or vertical guide."""
    angle = place.get("angle", 0) % 360
    return [0 if angle == 0 else place["x"], 0 if angle == 90 else place["y"], angle]


def drawing_values(drawing, stations, backgrounds):
    """What a drawing shows and where it belongs, from Babelfont JSON."""
    master = drawing.get("master") or {}
    kind, station = master.get("type", "FreeFloating"), master.get("master")
    if station and drawing.get("id") == station and not drawing.get("name"):
        # Glyphs knows a station's own drawing by its id, whatever else it says.
        kind = "DefaultForMaster"
    if station is not None and station not in stations:
        # Of a station that is gone. It comes back as an extra one of the first.
        kind, station = "AssociatedWithMaster", next(iter(stations))
    extra = kind != "DefaultForMaster"
    out = {
        "kind": kind,
        "station": stations.get(station, "none"),
        # In a UFO, the drawing at a station has no name.
        "name": (drawing.get("name") or "") if extra else "",
        "location": drawing.get("location") or {},
        "width": drawing.get("width", 0),
        "anchors": sorted([a["name"], a["x"], a["y"]] for a in drawing.get("anchors", [])),
        "guides": [guide_line(guide["pos"]) for guide in drawing.get("guides", [])],
    }
    attributes = (drawing.get("format_specific") or {}).get("com.schriftgestalt.Glyphs.attr") or {}
    rules = attributes.get("axisRules") or []
    out["axis range"] = rules if any(rules) else []
    # A UFO has the paths and the components of a drawing in two lists.
    out["paths"], out["components"] = [], []
    for shape in drawing.get("shapes", []):
        if "nodes" not in shape:
            out["components"].append([shape["reference"], *matrix(shape.get("transform") or {})])
            continue
        nodes = [[n["x"], n["y"], n["nodetype"], n.get("smooth", False)] for n in shape["nodes"]]
        if not shape["closed"] and nodes:
            # The type of the first node of an open path says nothing.
            nodes[0][2] = "start"
        if nodes:
            out["paths"].append({"closed": shape["closed"], "nodes": nodes})
    background = backgrounds.get(drawing.get("background_layer_id"))
    if background:
        background = drawing_values(background, stations, {})
        out["background"] = {key: background[key] for key in ("paths", "components")}
    return out


def drawings_of(font):
    """Every drawing of an open font, by glyph. Their order doesn't count."""
    data = json.loads(font.toJSONString())
    stations = {master["id"]: index for index, master in enumerate(data["masters"])}
    out = {}
    for glyph in data["glyphs"]:
        layers = glyph.get("layers", [])
        backgrounds = {layer.get("id"): layer for layer in layers if layer.get("is_background")}
        drawings = [drawing_values(x, stations, backgrounds) for x in layers if not x.get("is_background")]
        drawings.sort(key=lambda x: json.dumps(x, sort_keys=True))
        flatten(drawings, f"/glyphs/[{glyph['name']}]/drawings", out)
    return out


def convert_child(path, target):
    """Prints how the drawings differ once the font is saved as a designspace."""
    from counterpunch import Font

    font = Font.open(path, automatics=False)
    before = drawings_of(font)
    font.save(target)
    after = drawings_of(Font.open(target, automatics=False))
    print(json.dumps(differences(before, after)))


def save_child(case, path, target):
    """Runs in a process of its own: a crash fails one font, not the run."""
    sys.path.insert(0, str(REPO / "counterpunch-py" / "python"))
    if case == "convert":
        return convert_child(path, target)
    from counterpunch import Font

    font = Font.open(path, automatics=False)
    expected = {}
    if case == "save":
        font.save(target)
    elif case == "font":
        expected["note"] = [font.note, NOTE]
        font.note = NOTE
        font.save()
    else:
        for glyph in font.glyphs:
            if glyph.name != ".notdef" and len(glyph.drawings):
                drawing = glyph.drawings[0]
                expected["glyph"] = glyph.name
                expected["width"] = [drawing.width, drawing.width + WIDTH]
                drawing.width = drawing.width + WIDTH
                break
        font.save()
    print(json.dumps(expected))


def drop_expected(case, expected, found):
    """Takes the edit itself out of the differences."""
    out = {}
    for difference, examples in found.items():
        left = []
        for path, old, new in examples:
            if case == "font" and new == NOTE and re.search(r"(^|/)note$", path):
                continue
            if case == "glyph" and expected.get("glyph"):
                glyph = f"[{expected['glyph']}]"
                old_width, new_width = (scalar(w) for w in expected["width"])
                if (
                    glyph in path
                    and re.search(r"/width$|advance/\[0\]@width$", path)
                    and new == new_width
                    and old in (old_width, None)
                ):
                    continue
            left.append((path, old, new))
        if left:
            out[difference] = left
    return out


def is_glyphs2(path):
    if path.suffix not in (".glyphs", ".glyphspackage"):
        return False
    with open(path / "fontinfo.plist" if path.is_dir() else path, "rb") as file:
        return b".formatVersion" not in file.read(400)


def contents(path):
    """What a Glyphs file of either version holds, in the same terms."""
    path = Path(path)
    if path.is_dir():
        font = read_openstep((path / "fontinfo.plist").read_text(encoding="utf-8"))
        font["glyphs"] = package_glyphs(path)
    else:
        font = read_openstep(path.read_text(encoding="utf-8"))
    out = {}

    def layer(place, data):
        shapes = data.get("shapes", [])
        paths = data.get("paths", []) + [x for x in shapes if "nodes" in x]
        parts = data.get("components", []) + [x for x in shapes if "ref" in x]
        out[f"{place}/width"] = scalar(data.get("width", 600))
        out[f"{place}/nodes"] = [len(x.get("nodes", [])) for x in paths]
        out[f"{place}/components"] = [x.get("ref", x.get("name")) for x in parts]
        out[f"{place}/anchors"] = sorted(x["name"] for x in data.get("anchors", []))
        if "background" in data:
            layer(f"{place}/background", data["background"])

    for glyph in font.get("glyphs", []):
        for data in glyph.get("layers", []):
            layer(f"/glyphs/[{glyph['glyphname']}]/layers/[{data['layerId']}]", data)
    for key in ("kerning", "kerningLTR", "kerningRTL", "vertKerning", "kerningVertical"):
        direction = "vertical" if "ert" in key else "horizontal"
        for master, firsts in font.get(key, {}).items():
            for first, seconds in firsts.items():
                for second, value in seconds.items():
                    pair = "/".join(sorted((first, second)) if key == "kerningRTL" else (first, second))
                    out[f"/kerning-{direction}/{master}/{pair}"] = scalar(value)
    for master in font.get("fontMaster", []):
        out[f"/fontMaster/[{master['id']}]"] = ""
    return out


def run_child(case, path, target, folder):
    run = subprocess.run(
        [sys.executable, __file__, "--child", case, str(path), str(target)],
        capture_output=True,
        text=True,
    )
    if run.returncode:
        last = (run.stderr.strip().splitlines() or [f"exit {run.returncode}"])[-1]
        return None, last.replace(str(folder), "")[:300]
    return json.loads(run.stdout.strip().splitlines()[-1]), None


def as_result(found):
    return (
        "differences",
        {d: (len(e), min(e, key=lambda x: x[0])) for d, e in found.items()},
        {d: e[:50] for d, e in found.items()},
    )


def check(source, cases):
    source = Path(source)
    if not is_glyphs2(source):
        return check_cases(source, cases)
    with tempfile.TemporaryDirectory(prefix="font-roundtrip-") as folder:
        upgraded = Path(folder) / source.name
        _, error = run_child("save", source, upgraded, folder)
        if error:
            return {"upgrade": ("error", error)}
        try:
            upgrade = as_result(differences(contents(source), contents(upgraded)))
        except Exception as error:  # noqa: BLE001 - a broken source is a result
            return {"upgrade": ("unreadable", repr(error)[:200])}
        return {"upgrade": upgrade, **check_cases(upgraded, cases)}


def check_cases(source, cases):
    results = {}
    try:
        before = read_font(source)
    except Exception as error:  # noqa: BLE001 - a broken source is a result
        return {case: ("unreadable", repr(error)[:200]) for case in cases}
    for case in cases:
        if case == "convert" and source.suffix not in (".glyphs", ".glyphspackage"):
            continue
        with tempfile.TemporaryDirectory(prefix="font-roundtrip-") as folder:
            folder = Path(folder)
            path = copy_source(source, folder / "in") if source.suffix == ".designspace" else None
            if path is None:
                (folder / "in").mkdir()
                path = copy_source(source, folder / "in")
            target = path
            if case in ("save", "convert"):
                target = folder / "out" / path.name
                target.parent.mkdir()
            if case == "convert":
                target = target.with_suffix(".designspace")
            expected, error = run_child(case, path, target, folder)
            if error:
                results[case] = ("error", error)
                continue
            if case == "convert":
                results[case] = as_result({d: [tuple(x) for x in e] for d, e in expected.items()})
                continue
            try:
                after = read_font(target)
            except Exception as error:  # noqa: BLE001
                results[case] = ("unreadable after saving", repr(error)[:200])
                continue
            results[case] = as_result(drop_expected(case, expected, differences(before, after)))
    return results


# --------------------------------------------------------------- running


def all_sources(root):
    found = []
    for folder, folders, files in os.walk(root):
        for name in sorted(folders):
            if name.endswith((".ufo", ".glyphspackage")):
                found.append(os.path.join(folder, name))
        folders[:] = sorted(f for f in folders if not f.endswith((".ufo", ".glyphspackage")))
        found += [os.path.join(folder, f) for f in sorted(files) if f.endswith((".glyphs", ".designspace"))]
    return found


def digest(source):
    path = Path(source)
    files = sorted(f for f in path.rglob("*") if f.is_file()) if path.is_dir() else [path]
    if path.suffix == ".designspace":
        return source  # refers to other files
    found = hashlib.sha1()
    for file in files:
        found.update(str(file.relative_to(path)).encode() + file.read_bytes())
    return found.digest()


def main():
    if sys.argv[1:2] == ["--child"]:
        return save_child(*sys.argv[2:])
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("paths", nargs="*")
    parser.add_argument("--root", default=os.environ.get("GF_SOURCES", REPO.parent.parent / "gfsources" / "sources"))
    parser.add_argument("--sample", default=HERE / "font-roundtrip-sample.txt")
    parser.add_argument("--all", action="store_true")
    parser.add_argument("--cases", default="save,font,glyph,convert")
    parser.add_argument("--jobs", type=int, default=4)
    parser.add_argument("--unique", action="store_true", help="checks one of several identical sources")
    parser.add_argument("--report", help="writes every difference as JSON")
    args = parser.parse_args()
    root = Path(args.root)
    only = {}
    if args.paths:
        sources = args.paths
    elif args.all:
        sources = all_sources(root)
    else:
        lines = Path(args.sample).read_text().splitlines()
        lines = [line.partition(" | ") for line in lines if line and not line.startswith("#")]
        sources = [str(root / path) for path, _, _ in lines]
        only = {str(root / path): own.split(",") for path, _, own in lines if own}
    missing = [s for s in sources if not os.path.exists(s)]
    if missing or not sources:
        print(f"{len(missing)} sources are missing, for example {missing[:1]}", file=sys.stderr)
        return 2

    if args.unique:
        sources = list({digest(source): source for source in reversed(sources)}.values())[::-1]
    known = load_known()
    cases = args.cases.split(",")
    unexpected = collections.defaultdict(list)
    expected = collections.Counter()
    clean = 0
    with concurrent.futures.ProcessPoolExecutor(args.jobs) as pool:
        jobs = {
            pool.submit(check, source, [c for c in cases if c in only.get(source, cases)]): source
            for source in sources
        }
        for done, job in enumerate(concurrent.futures.as_completed(jobs), 1):
            source = jobs[job]
            name = os.path.relpath(source, root)
            suffix = Path(source).suffix
            bad = False
            for case, result in job.result().items():
                if result[0] != "differences":
                    found = {f"{result[0]}: {result[1]}": (1, ("", None, None))}
                    examples = {k: [] for k in found}
                else:
                    found, examples = result[1], result[2]
                for difference, (count, example) in found.items():
                    reason = reason_for(known, name, suffix, case, difference, examples[difference])
                    if reason:
                        expected[reason] += 1
                    else:
                        bad = True
                        if (suffix, case, difference) not in unexpected:
                            print(f"new: {suffix} {case}: {difference} in {name}", file=sys.stderr, flush=True)
                        unexpected[suffix, case, difference].append((name, count, example))
            clean += not bad
            if done % 50 == 0:
                print(f"{done}/{len(sources)}, {clean} as expected", file=sys.stderr, flush=True)

    for reason, count in expected.most_common():
        print(f"known, {count}×: {reason}")
    ranked = sorted(unexpected.items(), key=lambda item: -len(item[1]))
    for (suffix, case, difference), fonts in ranked[:200]:
        name, count, (path, old, new) = fonts[0]
        shown = f"{str(old)[:60]!r} → {str(new)[:60]!r}" if path else ""
        print(f"NEW {len(fonts)} {suffix} {case}: {difference} | {count}× in {name}: {path[:110]} {shown}")
    if args.report:
        with open(args.report, "w") as file:
            json.dump(
                [
                    {"format": s, "case": c, "difference": d, "fonts": fonts}
                    for (s, c, d), fonts in ranked
                ],
                file,
                indent=1,
            )
    print(f"{clean} of {len(sources)} sources are as expected; {len(unexpected)} unexpected kinds of difference")
    return 1 if unexpected else 0


if __name__ == "__main__":
    sys.exit(main())
