#!/usr/bin/env python3
"""API Documentation Generator — Unified Python Model Introspection.

Generates `API.md` (repo root) and `documentation/python/06-python-api.md`
directly from the single shared Python Font Object Model in
`counterpunch-py/python/counterpunch/model.py`.
"""

from __future__ import annotations

import ast
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
MODEL_PATH = REPO_ROOT / "counterpunch-py" / "python" / "counterpunch" / "model.py"
TYPES_PATH = REPO_ROOT / "counterpunch-py" / "python" / "counterpunch" / "_types.py"
API_MD_PATH = REPO_ROOT / "API.md"
HANDBOOK_MD_PATH = REPO_ROOT / "documentation" / "python" / "06-python-api.md"

CLASS_ORDER = [
    "Font",
    "FontNames",
    "Features",
    "Glyph",
    "FeatureVariationGlyph",
    "Drawing",
    "Shape",
    "Path",
    "PathStroke",
    "PathBoolean",
    "Node",
    "PenPoint",
    "Component",
    "ComponentTransform",
    "Anchor",
    "Guide",
    "Axis",
    "Station",
    "Instance",
    "ShapedGlyph",
]

HIDDEN_METHODS: dict[str, set[str]] = {
    "Font": {
        "from_cloud_snapshot",
        "cloud_shard_ids",
        "apply_cloud_updates",
        "export_cloud_updates",
        "commit_cloud_push",
        "rebuildAutomaticCompositesForKerningGroupMembership",
        "analyzeOpenTypeCode",
        # Duplicate aliases kept in Python for compatibility, omitted from docs
        "from_json_string",
        "expand_strokes",
        "findStationById",
        "findInstanceById",
    },
    "FontNames": {"to_py"},
    "Features": {"to_py"},
    "ComponentTransform": {"to_py"},
    "Drawing": {"toCompileJSON"},
    "Glyph": {"getFeatureVariationDrawingEntries"},
}

STANDALONE_ONLY_METHODS: dict[str, set[str]] = {
    "Font": {
        "new",
        "open",
        "fromJSONString",
        "open_cloud",
        "save_to_cloud",
        "pull",
        "push",
        "copy",
        "apply_delta",
        "dirty_report",
        "close",
        "save",
        "compile",
        "shape",
    },
}

STANDALONE_ONLY_CLASSES: set[str] = {"ShapedGlyph"}

HIDDEN_TYPES: set[str] = {
    "FeatureVariationDrawingEntry",
    "OpenTypeCodeAnalysis",
}

STANDALONE_ONLY_TYPES: set[str] = {
    "ProgressCallback",
    "CompileFilterSpec",
    "ShapingDirection",
    "DirtyReport",
    "PushResult",
    "SparseSavePlan",
}

ACCESS_SNIPPETS: dict[str, str] = {
    "Font": (
        "# In the browser editor (fonteditor is preloaded):\n"
        "font = Font()\n\n"
        "# In standalone Python (counterpunch-py):\n"
        'from counterpunch import Font\n'
        'font = Font.open("MyFont.glyphspackage", automatics=True)\n'
        '# Or create a blank font:\n'
        'font = Font.new("MySans", upm=1000)'
    ),
    "FontNames": 'font.names.family_name["dflt"] = "MySans"',
    "Features": 'font.features.addFeature("liga", "sub f i by f_i;")',
    "Glyph": 'glyph = font.findGlyph("A")  # or font.glyphs["A"] / font.glyphs[0]',
    "FeatureVariationGlyph": "fv = glyph.featureVariations[0]",
    "Drawing": 'drawing = glyph.findDrawingByStationId(station.id)  # or glyph.drawings[0]',
    "Shape": "shape = drawing.shapes[0]",
    "Path": "path = drawing.paths[0]",
    "PathStroke": "stroke = path.stroke",
    "PathBoolean": "boolean = path.boolean",
    "Node": "node = path.nodes[0]",
    "PenPoint": "pp = node.penPoint  # or node.penPoints[0]",
    "Component": "component = drawing.components[0]",
    "ComponentTransform": "component.transform.translation = [120, 0]",
    "Anchor": 'anchor = drawing.findAnchor("top")  # or drawing.anchors[0]',
    "Guide": 'guide = drawing.findGuide("x-height")  # or station.findGuide("x-height")',
    "Axis": 'axis = font.findAxisByTag("wght")  # or font.findAxisByName("Weight")',
    "Station": 'station = font.findStationByName("Regular")  # or font.findStation(id)',
    "Instance": 'instance = font.findInstanceByName("Bold")  # or font.instances[0]',
    "ShapedGlyph": 'shaped = font.shape("Hello")  # list[ShapedGlyph]',
}


def _clean_doc(doc: str) -> str:
    """Dedent indented code blocks under `Example:` so Markdown renders fenced blocks properly."""
    if not doc:
        return ""
    out_lines: list[str] = []
    in_example = False
    for line in doc.splitlines():
        if line.strip() == "Example:":
            in_example = True
            out_lines.append("**Example:**")
            continue
        if in_example:
            if line.startswith("    "):
                out_lines.append(line[4:])
                continue
            elif line.strip() == "":
                out_lines.append("")
                continue
            else:
                in_example = False
        out_lines.append(line)
    return "\n".join(out_lines)


def _clean_type(text: str) -> str:
    return (
        text.replace("_AttrDictProxy", "dict")
        .replace("_CodepointsProxy", "list[int]")
        .replace("_DeletableSequence", "Sequence")
        .replace("_GlyphCollection", "Sequence[Glyph]")
    )


def _unparse(node: ast.AST | None) -> str:
    if node is None:
        return "object"
    return _clean_type(ast.unparse(node))


def _format_args(args: ast.arguments) -> str:
    parts: list[str] = []
    positional = list(args.posonlyargs) + list(args.args)
    if positional and positional[0].arg in ("self", "cls"):
        positional = positional[1:]
    defaults = [None] * (len(positional) - len(args.defaults)) + list(args.defaults)
    for arg, default in zip(positional, defaults):
        ann = f": {_unparse(arg.annotation)}" if arg.annotation else ""
        if default is not None:
            parts.append(f"{arg.arg}{ann} = {_unparse(default)}")
        else:
            parts.append(f"{arg.arg}{ann}")
    if args.vararg:
        ann = f": {_unparse(args.vararg.annotation)}" if args.vararg.annotation else ""
        parts.append(f"*{args.vararg.arg}{ann}")
    elif args.kwonlyargs:
        parts.append("*")
    for arg, default in zip(args.kwonlyargs, args.kw_defaults):
        ann = f": {_unparse(arg.annotation)}" if arg.annotation else ""
        if default is not None:
            parts.append(f"{arg.arg}{ann} = {_unparse(default)}")
        else:
            parts.append(f"{arg.arg}{ann}")
    if args.kwarg:
        ann = f": {_unparse(args.kwarg.annotation)}" if args.kwarg.annotation else ""
        parts.append(f"**{args.kwarg.arg}{ann}")
    return ", ".join(parts)


def _parse_class(cls_node: ast.ClassDef) -> dict:
    doc = ast.get_docstring(cls_node) or ""
    props: dict[str, dict] = {}
    methods: list[dict] = []

    for item in cls_node.body:
        if isinstance(item, ast.Assign) and len(item.targets) == 1 and isinstance(item.targets[0], ast.Name):
            name = item.targets[0].id
            if name.startswith("_"):
                continue
            val = item.value
            if isinstance(val, ast.Call) and isinstance(val.func, ast.Name):
                fn = val.func.id
                if fn == "property":
                    rw = len(val.args) >= 2
                    props[name] = {"name": name, "type": "Any", "rw": rw, "doc": ""}
                elif fn == "_data_prop":
                    ptype = "Any"
                    if len(val.args) >= 2 and isinstance(val.args[1], ast.Name):
                        ptype = val.args[1].id
                    props[name] = {"name": name, "type": ptype, "rw": False, "doc": ""}
                elif fn == "_dict_prop":
                    props[name] = {"name": name, "type": "dict", "rw": False, "doc": ""}
            elif isinstance(val, ast.Name) and not val.id.startswith("_"):
                # Method alias like `findStationById = findStation`
                target = next((m for m in methods if m["name"] == val.id), None)
                if target is not None:
                    alias = dict(target)
                    alias["name"] = name
                    methods.append(alias)
        elif isinstance(item, ast.AnnAssign) and isinstance(item.target, ast.Name):
            name = item.target.id
            if not name.startswith("_"):
                props[name] = {
                    "name": name,
                    "type": _unparse(item.annotation),
                    "rw": False,
                    "doc": "",
                }
        elif isinstance(item, ast.FunctionDef):
            name = item.name
            if name.startswith("_"):
                continue
            decorators = [ast.unparse(d) for d in item.decorator_list]
            if "property" in decorators:
                props[name] = {
                    "name": name,
                    "type": _unparse(item.returns) if item.returns else "Any",
                    "rw": False,
                    "doc": ast.get_docstring(item) or "",
                }
            elif any(d.endswith(".setter") for d in decorators):
                if name in props:
                    props[name]["rw"] = True
            else:
                methods.append(
                    {
                        "name": name,
                        "args": _format_args(item.args),
                        "returns": _unparse(item.returns) if item.returns else "None",
                        "doc": ast.get_docstring(item) or "",
                        "classmethod": "classmethod" in decorators,
                    }
                )

    hidden_for_cls = HIDDEN_METHODS.get(cls_node.name, set())
    return {
        "name": cls_node.name,
        "doc": doc,
        "props": list(props.values()),
        "methods": [m for m in methods if m["name"] not in hidden_for_cls],
    }


def _parse_types_module() -> tuple[list[tuple[str, str]], list[dict]]:
    if not TYPES_PATH.is_file():
        return [], []
    tree = ast.parse(TYPES_PATH.read_text(encoding="utf-8"), filename=str(TYPES_PATH))
    aliases: list[tuple[str, str]] = []
    typed_dicts: list[dict] = []
    for node in tree.body:
        if isinstance(node, ast.Assign) and len(node.targets) == 1 and isinstance(node.targets[0], ast.Name):
            name = node.targets[0].id
            if not name.startswith("_"):
                aliases.append((name, ast.unparse(node.value)))
        elif isinstance(node, ast.ClassDef):
            base_names = [ast.unparse(b) for b in node.bases]
            if "TypedDict" not in base_names:
                continue
            fields: list[tuple[str, str]] = []
            for item in node.body:
                if isinstance(item, ast.AnnAssign) and isinstance(item.target, ast.Name):
                    fields.append((item.target.id, _unparse(item.annotation)))
            typed_dicts.append(
                {
                    "name": node.name,
                    "doc": ast.get_docstring(node) or "",
                    "fields": fields,
                }
            )
    return aliases, typed_dicts


def generate() -> str:
    tree = ast.parse(MODEL_PATH.read_text(encoding="utf-8"), filename=str(MODEL_PATH))
    classes_by_name: dict[str, dict] = {}
    for node in tree.body:
        if isinstance(node, ast.ClassDef) and node.name in CLASS_ORDER:
            classes_by_name[node.name] = _parse_class(node)
    type_aliases, typed_dicts = _parse_types_module()

    lines: list[str] = [
        "# Python API",
        "",
        "*Auto-generated from Counterpunch’s unified Python Font Object Model (`counterpunch/model.py`)*",
        "",
        "Counterpunch uses one shared Python Font Object Model across both the in-browser editor (Pyodide) and the standalone `counterpunch` Python package (`counterpunch-py`).",
        "",
        "## Table of Contents",
        "",
        "- [Overview](#overview)",
        "- [Class Reference](#class-reference)",
    ]

    for cls_name in CLASS_ORDER:
        info = classes_by_name.get(cls_name)
        if not info:
            continue
        summary = info["doc"].splitlines()[0] if info["doc"] else ""
        entry = (
            f"  - [{cls_name}](#{cls_name.lower()}) — {summary}"
            if summary
            else f"  - [{cls_name}](#{cls_name.lower()})"
        )
        if cls_name in STANDALONE_ONLY_CLASSES:
            lines.extend(["<!-- standalone-only-start -->", entry, "<!-- standalone-only-end -->"])
        else:
            lines.append(entry)

    lines.extend(
        [
            "- [Data Types & Schemas](#data-types--schemas)",
            "- [Browser Editor Extensions](#browser-editor-extensions)",
            "",
            "---",
            "",
            "## Overview",
            "",
            "All objects in the hierarchy are live facades over the underlying font document—mutations take effect immediately. Every object supports `parent()` for navigating up to the root `Font`, value equality (`==`), hashing, and clean `repr()`/`str()` output.",
            "",
            "### Conventions & Units",
            "",
            "- **Font coordinates & metrics:** Font units, Y-up.",
            "- **Userspace vs. designspace:** `Axis.min`, `Axis.default`, and `Axis.max` are in **userspace**; `Station.location`, `Instance.location`, `Drawing.location`, and `AxisRule` are in **designspace**; `Axis.map` pairs are `(userspace, designspace)`.",
            "- **Angles:** `ComponentTransform.rotation` and `skew` are in **radians**; `Guide.pos[\"angle\"]`, `Path.rotate(degrees)`, `Drawing.rotate(degrees)`, and `PenPoint.angle` are in **degrees**.",
            "- **Colors:** `GuideColor` channels (`r`, `g`, `b`, `a`) are integers in `0..255`.",
            "- **Live dicts:** Dict-like properties (`font.names.*`, `font.custom_ot_values`, `station.name`, `station.metrics`, `station.kerning`, `station.kerning_rtl`) are mutated in-place (`d[k] = v`, `del d[k]`) even when the property itself cannot be reassigned.",
            "",
            "### Addressing Named Objects",
            "",
            "Every named collection provides `find*` helpers so you never need to scan lists manually:",
            "",
            "```python",
            'glyph = font.findGlyph("a")                 # or font.glyphs["a"]',
            'axis = font.findAxisByTag("wght")           # or font.findAxisByName("Weight")',
            'station = font.findStationByName("Regular") # or font.findStation(station_id)',
            'instance = font.findInstanceByName("Bold")  # or font.findInstance(instance_id)',
            'drawing = glyph.findDrawingByStationId(station.id)  # or glyph.findDrawingByName("Regular")',
            'anchor = drawing.findAnchor("top")',
            'guide = drawing.findGuide("x-height")       # or station.findGuide("x-height")',
            "```",
            "",
            "---",
            "",
            "## Class Reference",
            "",
        ]
    )

    for cls_name in CLASS_ORDER:
        info = classes_by_name.get(cls_name)
        if not info:
            continue
        is_standalone_cls = cls_name in STANDALONE_ONLY_CLASSES
        if is_standalone_cls:
            lines.append("<!-- standalone-only-start -->")
        lines.append(f"## {cls_name}")
        lines.append("")
        if info["doc"]:
            lines.append(_clean_doc(info["doc"]))
            lines.append("")
        snippet = ACCESS_SNIPPETS.get(cls_name)
        if snippet:
            lines.extend(["**Access:**", "```python", snippet, "```", ""])

        rw_props = [p for p in info["props"] if p["rw"]]
        ro_props = [p for p in info["props"] if not p["rw"]]
        if rw_props or ro_props:
            lines.append("### Properties")
            lines.append("")
            if rw_props:
                lines.append("#### Read/Write Properties")
                lines.append("")
                for p in rw_props:
                    desc = f": {p['doc']}" if p["doc"] else ""
                    lines.append(f"- **`{p['name']}`** (`{p['type']}`){desc}")
                lines.append("")
            if ro_props:
                lines.append("#### Read-Only Properties")
                lines.append("")
                for p in ro_props:
                    desc = f": {p['doc']}" if p["doc"] else ""
                    lines.append(f"- **`{p['name']}`** (`{p['type']}`){desc}")
                lines.append("")

        if info["methods"]:
            standalone_names = STANDALONE_ONLY_METHODS.get(cls_name, set())
            core_methods = [m for m in info["methods"] if m["name"] not in standalone_names]
            standalone_methods = [m for m in info["methods"] if m["name"] in standalone_names]
            if core_methods:
                lines.append("### Methods")
                lines.append("")
                for m in core_methods:
                    prefix = "@classmethod " if m["classmethod"] else ""
                    lines.append(f"#### `{prefix}{m['name']}({m['args']}) -> {m['returns']}`")
                    if m["doc"]:
                        lines.append(_clean_doc(m["doc"]))
                    lines.append("")
            if standalone_methods:
                lines.extend(
                    [
                        "<!-- standalone-only-start -->",
                        "### Standalone `counterpunch-py` Runtime (File, Cloud, Compile & Shape)",
                        "",
                        "*Available in standalone `counterpunch-py` scripts and CLI; managed by the editor UI and Binary Font tools inside the browser.*",
                        "",
                    ]
                )
                for m in standalone_methods:
                    prefix = "@classmethod " if m["classmethod"] else ""
                    lines.append(f"#### `{prefix}{m['name']}({m['args']}) -> {m['returns']}`")
                    if m["doc"]:
                        lines.append(_clean_doc(m["doc"]))
                    lines.append("")
                lines.append("<!-- standalone-only-end -->")
                lines.append("")

        lines.extend(["---", ""])
        if is_standalone_cls:
            lines.append("<!-- standalone-only-end -->")
            lines.append("")

    visible_aliases = [(n, d) for n, d in type_aliases if n not in HIDDEN_TYPES]
    core_aliases = [(n, d) for n, d in visible_aliases if n not in STANDALONE_ONLY_TYPES]
    standalone_aliases = [(n, d) for n, d in visible_aliases if n in STANDALONE_ONLY_TYPES]
    visible_tds = [td for td in typed_dicts if td["name"] not in HIDDEN_TYPES]
    core_tds = [td for td in visible_tds if td["name"] not in STANDALONE_ONLY_TYPES]
    standalone_tds = [td for td in visible_tds if td["name"] in STANDALONE_ONLY_TYPES]

    if visible_aliases or visible_tds:
        lines.extend(["## Data Types & Schemas", ""])
        if core_aliases:
            lines.extend(["### Type Aliases", "", "| Type | Definition |", "| --- | --- |"])
            for alias_name, alias_def in core_aliases:
                escaped = alias_def.replace("|", "\\|")
                lines.append(f"| `{alias_name}` | `{escaped}` |")
            lines.append("")
        for td in core_tds:
            lines.append(f"### {td['name']}")
            lines.append("")
            if td["doc"]:
                lines.append(_clean_doc(td["doc"]))
                lines.append("")
            if td["fields"]:
                lines.extend(["| Field | Type |", "| --- | --- |"])
                for fname, ftype in td["fields"]:
                    escaped_t = ftype.replace("|", "\\|")
                    lines.append(f"| `{fname}` | `{escaped_t}` |")
                lines.append("")
        if standalone_aliases or standalone_tds:
            lines.append("<!-- standalone-only-start -->")
            if standalone_aliases:
                lines.extend(
                    [
                        "### Standalone Type Aliases",
                        "",
                        "| Type | Definition |",
                        "| --- | --- |",
                    ]
                )
                for alias_name, alias_def in standalone_aliases:
                    escaped = alias_def.replace("|", "\\|")
                    lines.append(f"| `{alias_name}` | `{escaped}` |")
                lines.append("")
            for td in standalone_tds:
                lines.append(f"### {td['name']}")
                lines.append("")
                if td["doc"]:
                    lines.append(_clean_doc(td["doc"]))
                    lines.append("")
                if td["fields"]:
                    lines.extend(["| Field | Type |", "| --- | --- |"])
                    for fname, ftype in td["fields"]:
                        escaped_t = ftype.replace("|", "\\|")
                        lines.append(f"| `{fname}` | `{escaped_t}` |")
                    lines.append("")
            lines.append("<!-- standalone-only-end -->")
            lines.append("")
        lines.extend(["---", ""])

    lines.extend(
        [
            "## Browser Editor Extensions",
            "",
            "When running inside the Counterpunch browser editor (Pyodide), the preloaded `fonteditor` module exposes additional session helpers and UI-bound properties:",
            "",
            "- **Global accessors:** `Font()`, `OtherFonts()`, `Glyph()`, `Drawing()`, `Station()`, `Context()`, `SetContextPatch(patch)`, `Notification(title, body=\"\")`.",
            "- **Drawing UI properties:** `drawing.selection` (live editable selection list), `drawing.linked`, `drawing.computedAnchors()`, `drawing.backgroundDrawing`.",
            "- **Glyph editor metadata:** `glyph.glyphData`, `glyph.hasQaIssues`, `glyph.qa`.",
            "",
            "---",
            "",
            "*Generated by `scripts/generate-api-docs.py`*",
            "",
        ]
    )

    return "\n".join(lines)


def main() -> None:
    content = generate()
    API_MD_PATH.write_text(content, encoding="utf-8")
    HANDBOOK_MD_PATH.write_text(content, encoding="utf-8")
    print(f"Wrote {API_MD_PATH.relative_to(REPO_ROOT)} and {HANDBOOK_MD_PATH.relative_to(REPO_ROOT)}")


if __name__ == "__main__":
    main()
