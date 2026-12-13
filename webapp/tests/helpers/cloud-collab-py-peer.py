#!/usr/bin/env python3
"""Persistent NDJSON stdio worker wrapping `counterpunch-py` as an active
bidirectional cloud-collab fuzz peer.

Spawned once per fuzz run by `cloud-collab-py-peer.ts`. Keeps one live
`Font.open_cloud(..., read_only=False)` handle open in `counterpunch-core`'s
`SessionArena` across Phase 1..5 so Python participates as a real peer
alongside the 5 browser windows.

Protocol: one JSON object per line on stdin, one JSON response object per line
on stdout. Never writes non-JSON output to stdout.
"""

from __future__ import annotations

import json
import math
import struct
import sys
import traceback
from typing import Any

from counterpunch import Font, shape_ttf_bytes


def _round3(value: Any) -> Any:
    if isinstance(value, bool):
        return value
    if isinstance(value, (int, float)):
        if not math.isfinite(value):
            return value
        # Match JS Math.round(v * 1000) / 1000 (round half toward +infinity)
        rounded = math.floor(float(value) * 1000.0 + 0.5) / 1000.0
        # Avoid -0.0 in JSON output
        if rounded == 0.0:
            return 0
        if rounded.is_integer():
            return int(rounded)
        return rounded
    return value


def _node_of(node: dict[str, Any]) -> list[Any]:
    nodetype = str(node.get("nodetype") or node.get("type") or "")
    return [
        _round3(node.get("x", 0)),
        _round3(node.get("y", 0)),
        nodetype[:1],
        1 if node.get("smooth") else 0,
    ]


def _component_of(item: dict[str, Any]) -> dict[str, Any]:
    transform = item.get("transform") or {}
    raw_translation = transform.get("translation") or [0, 0]
    raw_scale = transform.get("scale") or [1, 1]
    raw_skew = transform.get("skew") or [0, 0]
    scale = [_round3(raw_scale[0]), _round3(raw_scale[1])]
    rotation = _round3(transform.get("rotation", 0))
    skew = [_round3(raw_skew[0]), _round3(raw_skew[1])]
    fmt = item.get("format_specific") or {}
    automatic = fmt.get("com.schriftgestalt.Glyphs.alignment") == 1
    out: dict[str, Any] = {
        "reference": str(item.get("reference", "")),
        "translation": [_round3(raw_translation[0]), _round3(raw_translation[1])],
        "automatic": automatic,
    }
    if scale[0] != 1 or scale[1] != 1:
        out["scale"] = scale
    if rotation != 0:
        out["rotation"] = rotation
    if skew[0] != 0 or skew[1] != 0:
        out["skew"] = skew
    return out


def _shape_of(item: dict[str, Any]) -> dict[str, Any]:
    if isinstance(item.get("reference"), str):
        return _component_of(item)
    return {
        "nodes": [_node_of(n) for n in (item.get("nodes") or [])],
        "closed": item.get("closed") is not False,
    }


def _anchors_of(anchors: list[dict[str, Any]] | None) -> list[list[Any]]:
    items = [
        [
            str(a.get("name", "")),
            _round3(a.get("x", 0)),
            _round3(a.get("y", 0)),
        ]
        for a in (anchors or [])
    ]
    items.sort(key=lambda a: a[0])
    return items


def _guides_of(guides: list[dict[str, Any]] | None) -> list[list[Any]]:
    items = []
    for g in guides or []:
        pos = g.get("pos") or {}
        items.append(
            [
                str(g.get("name") or ""),
                _round3(pos.get("x", 0)),
                _round3(pos.get("y", 0)),
                _round3(pos.get("angle", 0)),
            ]
        )
    items.sort(key=lambda entry: json.dumps(entry, separators=(",", ":")))
    return items


def _sorted_groups(groups: dict[str, list[str]] | None) -> dict[str, list[str]]:
    out: dict[str, list[str]] = {}
    for name in sorted((groups or {}).keys()):
        members = groups[name]
        if members:
            out[name] = sorted(str(m) for m in members)
    return out


def _sorted_pairs(pairs: dict[str, Any] | None) -> dict[str, Any]:
    out: dict[str, Any] = {}
    for pair in sorted((pairs or {}).keys()):
        val = pairs[pair]
        if val is not None:
            out[str(pair)] = _round3(val)
    return out


def _normalize_metrics(metrics: dict[str, Any] | None) -> dict[str, Any]:
    out: dict[str, Any] = {}
    for k in sorted((metrics or {}).keys()):
        v = metrics[k]
        if v is not None:
            out[str(k)] = _round3(v)
    return out


def _normalize_names(names: dict[str, Any] | None) -> dict[str, Any]:
    out: dict[str, Any] = {}
    for field in sorted((names or {}).keys()):
        val = names[field]
        if isinstance(val, dict):
            cleaned = {
                str(lang): str(text)
                for lang, text in sorted(val.items())
                if text is not None
            }
            if cleaned:
                out[str(field)] = cleaned
        elif val is not None:
            out[str(field)] = val
    return out


def _build_snapshot(
    font: Font,
    glyph_names: list[str],
    new_prefix: str = "fuzz.",
) -> dict[str, Any]:
    raw = json.loads(font.toJSONString())
    raw_glyphs_list = raw.get("glyphs") or []
    raw_glyph_by_name: dict[str, dict[str, Any]] = {
        str(g.get("name")): g for g in raw_glyphs_list if g.get("name") is not None
    }

    all_names = list(glyph_names)
    seen = set(all_names)
    extra = sorted(
        name
        for name in raw_glyph_by_name.keys()
        if name.startswith(new_prefix) and name not in seen
    )
    all_names.extend(extra)

    glyphs: dict[str, Any] = {}
    catalog: dict[str, list[int]] = {}
    for name in all_names:
        g = raw_glyph_by_name.get(name)
        if g is None:
            glyphs[name] = None
            catalog[name] = []
            continue
        catalog[name] = sorted(int(cp) for cp in (g.get("codepoints") or []))
        layers_out: dict[str, Any] = {}
        for layer in g.get("layers") or []:
            layer_id = str(layer.get("id", ""))
            layers_out[layer_id] = {
                "width": _round3(layer.get("width", 0)),
                "shapes": [_shape_of(s) for s in (layer.get("shapes") or [])],
                "anchors": _anchors_of(layer.get("anchors")),
                "guides": _guides_of(layer.get("guides")),
            }
        glyphs[name] = layers_out

    kerning: dict[str, dict[str, Any]] = {}
    kerning_rtl: dict[str, dict[str, Any]] = {}
    station_metrics: dict[str, dict[str, Any]] = {}
    for st in font.stations:
        sid = st.id
        kerning[sid] = _sorted_pairs(dict(st.kerning))
        kerning_rtl[sid] = _sorted_pairs(dict(st.kerning_rtl))
        station_metrics[sid] = _normalize_metrics(dict(st.metrics))

    groups = {
        "first": _sorted_groups(font.first_kern_groups),
        "second": _sorted_groups(font.second_kern_groups),
    }

    names = _normalize_names(font.names.as_dict())

    return {
        "glyphs": glyphs,
        "catalog": catalog,
        "kerning": kerning,
        "kerningRtl": kerning_rtl,
        "groups": groups,
        "stationMetrics": station_metrics,
        "names": names,
    }


def _pull_all_including_new_shards(font: Font) -> list[str]:
    """Pull all currently known shards; if catalog updates revealed newly added
    glyph shards, pull those as well so the local handle is fully up to date.
    """
    before = set(font.cloud_shard_ids())
    pulled = font.pull()
    after = set(font.cloud_shard_ids())
    discovered = sorted(after - before)
    if discovered:
        pulled_extra = font.pull(discovered)
        pulled = sorted(set(pulled) | set(pulled_extra))
    return pulled


def _format_shaped(shaped: list[Any]) -> list[dict[str, Any]]:
    return [
        {
            "glyph_id": int(sg.glyph_id),
            "glyph_name": str(sg.glyph_name),
            "cluster": int(sg.cluster),
            "x_advance": int(sg.x_advance),
            "y_advance": int(sg.y_advance),
            "x_offset": int(sg.x_offset),
            "y_offset": int(sg.y_offset),
        }
        for sg in shaped
    ]


def _apply_edit(font: Font, kind: str, params: dict[str, Any], skip_pull: bool) -> dict[str, Any]:
    if not skip_pull:
        _pull_all_including_new_shards(font)

    detail: dict[str, Any] = {"kind": kind}

    if kind == "outline_node":
        glyph_name = str(params.get("glyph", "a"))
        drawing_id = str(params.get("drawing", "M1"))
        dx = float(params.get("dx", 12))
        dy = float(params.get("dy", 0))
        g = font.findGlyph(glyph_name)
        if g is None:
            raise ValueError(f"outline_node: glyph '{glyph_name}' not found")
        d = g.findDrawingById(drawing_id) or g.findDrawingByStationId(drawing_id)
        if d is None:
            raise ValueError(f"outline_node: drawing '{drawing_id}' not found on '{glyph_name}'")
        paths = d.paths
        if not paths or not paths[0].nodes:
            raise ValueError(f"outline_node: no path nodes on '{glyph_name}/{drawing_id}'")
        node0 = paths[0].nodes[0]
        old_x, old_y = node0.x, node0.y
        node0.x = old_x + dx
        if dy != 0:
            node0.y = old_y + dy
        detail["node0Before"] = [_round3(old_x), _round3(old_y)]
        detail["node0After"] = [_round3(node0.x), _round3(node0.y)]

        if params.get("insert_and_remove_node"):
            before_count = len(paths[0].nodes)
            paths[0].insertNode(1, old_x + dx + 5, old_y + dy + 5, "Line", False)
            after_insert = len(paths[0].nodes)
            paths[0].removeNode(1)
            after_remove = len(paths[0].nodes)
            detail["nodeCountCycle"] = [before_count, after_insert, after_remove]
        elif "insert_node" in params and params["insert_node"] is not None:
            spec = params["insert_node"]
            paths[0].insertNode(
                int(spec.get("index", 1)),
                float(spec["x"]),
                float(spec["y"]),
                str(spec.get("nodetype", "Line")),
                bool(spec.get("smooth", False)),
            )
            detail["nodeCountAfter"] = len(paths[0].nodes)
        elif "remove_node_index" in params and params["remove_node_index"] is not None:
            paths[0].removeNode(int(params["remove_node_index"]))
            detail["nodeCountAfter"] = len(paths[0].nodes)

    elif kind == "anchor_cascade":
        glyph_name = str(params.get("glyph", "a"))
        drawing_id = str(params.get("drawing", "M1"))
        anchor_name = str(params.get("anchor", "top"))
        dx = float(params.get("dx", 14))
        dy = float(params.get("dy", 8))
        dep_glyph_name = str(params.get("dependent_glyph", "adieresis"))
        g = font.findGlyph(glyph_name)
        if g is None:
            raise ValueError(f"anchor_cascade: glyph '{glyph_name}' not found")
        d = g.findDrawingById(drawing_id) or g.findDrawingByStationId(drawing_id)
        if d is None:
            raise ValueError(f"anchor_cascade: drawing '{drawing_id}' not found on '{glyph_name}'")

        dep_before = None
        dep_g = font.findGlyph(dep_glyph_name)
        if dep_g is not None:
            dep_d = dep_g.findDrawingById(drawing_id) or dep_g.findDrawingByStationId(drawing_id)
            if dep_d is not None:
                dep_before = [
                    {
                        "reference": c.reference,
                        "translation": list(c.transform.get("translation", [0, 0]))
                        if isinstance(c.transform, dict)
                        else list(getattr(c.transform, "translation", [0, 0])),
                    }
                    for c in dep_d.components
                ]

        target_anchor = None
        for a in d.anchors:
            if a.name == anchor_name:
                target_anchor = a
                break
        if target_anchor is None:
            target_anchor = d.addAnchor(250 + dx, 520 + dy, anchor_name)
            detail["anchorBefore"] = None
        else:
            detail["anchorBefore"] = [_round3(target_anchor.x), _round3(target_anchor.y)]
            target_anchor.x = target_anchor.x + dx
            target_anchor.y = target_anchor.y + dy
        detail["anchorAfter"] = [_round3(target_anchor.x), _round3(target_anchor.y)]

        dep_after = None
        if dep_g is not None:
            dep_d = dep_g.findDrawingById(drawing_id) or dep_g.findDrawingByStationId(drawing_id)
            if dep_d is not None:
                dep_after = [
                    {
                        "reference": c.reference,
                        "translation": list(c.transform.get("translation", [0, 0]))
                        if isinstance(c.transform, dict)
                        else list(getattr(c.transform, "translation", [0, 0])),
                    }
                    for c in dep_d.components
                ]
        detail["dependentBefore"] = dep_before
        detail["dependentAfter"] = dep_after

    elif kind == "width_lsb_cascade":
        glyph_name = str(params.get("glyph", "n"))
        drawing_id = str(params.get("drawing", "M1"))
        delta_width = params.get("delta_width")
        delta_lsb = params.get("delta_lsb")
        g = font.findGlyph(glyph_name)
        if g is None:
            raise ValueError(f"width_lsb_cascade: glyph '{glyph_name}' not found")
        d = g.findDrawingById(drawing_id) or g.findDrawingByStationId(drawing_id)
        if d is None:
            raise ValueError(f"width_lsb_cascade: drawing '{drawing_id}' not found on '{glyph_name}'")
        detail["widthBefore"] = _round3(d.width)
        detail["lsbBefore"] = _round3(d.lsb)
        if delta_lsb is not None and float(delta_lsb) != 0:
            d.lsb = d.lsb + float(delta_lsb)
        if delta_width is not None and float(delta_width) != 0:
            d.width = d.width + float(delta_width)
        detail["widthAfter"] = _round3(d.width)
        detail["lsbAfter"] = _round3(d.lsb)

    elif kind == "kerning":
        station_id = str(params.get("station", "M1"))
        st = font.findStation(station_id)
        if st is None:
            raise ValueError(f"kerning: station '{station_id}' not found")
        ltr = params.get("ltr")
        if ltr is not None:
            left, right, val = str(ltr[0]), str(ltr[1]), int(round(float(ltr[2])))
            st.kerning[(left, right)] = val
            detail["ltr"] = [left, right, val]
        rtl = params.get("rtl")
        if rtl is not None:
            left, right, val = str(rtl[0]), str(rtl[1]), int(round(float(rtl[2])))
            st.kerning_rtl[(left, right)] = val
            detail["rtl"] = [left, right, val]

    elif kind == "catalog_add_delete":
        action = str(params.get("action", "add"))
        glyph_name = str(params["name"])
        if action == "add":
            codepoints = [int(cp) for cp in (params.get("codepoints") or [])]
            width = float(params.get("width", 520))
            g = font.addGlyph(glyph_name, "Base", codepoints=codepoints)
            # Ensure every station has a compatible closed rectangle path.
            for st in font.stations:
                d = g.findDrawingByStationId(st.id) or g.findDrawingById(st.id)
                if d is None:
                    d = g.addDrawing(
                        width,
                        station={"type": "DefaultForMaster", "master": st.id},
                        requestedDrawingId=st.id,
                    )
                else:
                    d.width = width
                if not d.paths:
                    p = d.addPath(closed=True)
                    p.insertNode(0, 60, 0, "Line", False)
                    p.insertNode(1, width - 60, 0, "Line", False)
                    p.insertNode(2, width - 60, 500, "Line", False)
                    p.insertNode(3, 60, 500, "Line", False)
            detail["added"] = glyph_name
            detail["drawingIds"] = [d.id for d in g.drawings]
        elif action == "delete":
            removed = font.deleteGlyphs([glyph_name])
            detail["deleted"] = glyph_name
            detail["removedCount"] = removed
        else:
            raise ValueError(f"catalog_add_delete: unknown action '{action}'")

    elif kind == "station_metadata":
        station_id = str(params.get("station", "M1"))
        st = font.findStation(station_id)
        if st is None:
            raise ValueError(f"station_metadata: station '{station_id}' not found")
        metric_key = params.get("metric_key")
        metric_value = params.get("metric_value")
        if metric_key is not None and metric_value is not None:
            st.metrics[str(metric_key)] = int(round(float(metric_value)))
            detail["metric"] = {str(metric_key): int(round(float(metric_value)))}
        designer = params.get("designer")
        if designer is not None:
            font.names.designer["dflt"] = str(designer)
            detail["designer"] = str(designer)

    elif kind == "concurrent_anchor_only":
        glyph_name = str(params.get("glyph", "o"))
        drawing_id = str(params.get("drawing", "M1"))
        anchor_name = str(params.get("anchor", "fuzz_py_concurrent"))
        ax = float(params.get("x", 265))
        ay = float(params.get("y", 545))
        g = font.findGlyph(glyph_name)
        if g is None:
            raise ValueError(f"concurrent_anchor_only: glyph '{glyph_name}' not found")
        d = g.findDrawingById(drawing_id) or g.findDrawingByStationId(drawing_id)
        if d is None:
            raise ValueError(f"concurrent_anchor_only: drawing '{drawing_id}' not found on '{glyph_name}'")
        existing = None
        for a in d.anchors:
            if a.name == anchor_name:
                existing = a
                break
        if existing is not None:
            existing.x = ax
            existing.y = ay
        else:
            d.addAnchor(ax, ay, anchor_name)
        detail["anchor"] = [anchor_name, _round3(ax), _round3(ay)]

    else:
        raise ValueError(f"Unknown edit kind: {kind!r}")

    push_result = font.push()
    return {"ok": True, "push": push_result, "detail": detail}


def main() -> int:
    font: Font | None = None
    try:
        for raw_line in sys.stdin:
            line = raw_line.strip()
            if not line:
                continue
            try:
                req = json.loads(line)
                cmd = req.get("cmd")
                if cmd == "open":
                    if font is not None:
                        font.close()
                        font = None
                    font = Font.open_cloud(
                        str(req["room_id"]),
                        token=str(req["token"]),
                        api_url=str(req["api_url"]),
                        read_only=bool(req.get("read_only", False)),
                    )
                    resp: dict[str, Any] = {
                        "ok": True,
                        "shardCount": len(font.cloud_shard_ids()),
                        "glyphCount": len(font.glyphs),
                    }
                elif cmd == "pull_and_snapshot":
                    if font is None:
                        raise RuntimeError("pull_and_snapshot called before open")
                    pulled = _pull_all_including_new_shards(font)
                    glyph_names = [str(n) for n in (req.get("glyph_names") or [])]
                    new_prefix = str(req.get("new_prefix", "fuzz."))
                    snapshot = _build_snapshot(font, glyph_names, new_prefix=new_prefix)
                    resp = {
                        "ok": True,
                        "pulledCount": len(pulled),
                        "snapshot": snapshot,
                    }
                    shape_text = req.get("shape_text")
                    if isinstance(shape_text, str) and shape_text:
                        loc = req.get("shape_location")
                        shaped = font.shape(shape_text, location=loc)
                        resp["shaped"] = _format_shaped(shaped)
                elif cmd == "edit":
                    if font is None:
                        raise RuntimeError("edit called before open")
                    resp = _apply_edit(
                        font,
                        str(req["kind"]),
                        dict(req.get("params") or {}),
                        bool(req.get("skip_pull", False)),
                    )
                elif cmd == "fresh_verify":
                    fresh = Font.open_cloud(
                        str(req["room_id"]),
                        token=str(req["token"]),
                        api_url=str(req["api_url"]),
                        read_only=True,
                    )
                    try:
                        glyph_names = [str(n) for n in (req.get("glyph_names") or [])]
                        new_prefix = str(req.get("new_prefix", "fuzz."))
                        snapshot = _build_snapshot(fresh, glyph_names, new_prefix=new_prefix)
                        ttf = fresh.compile()
                        sfnt_ver = struct.unpack_from(">I", ttf, 0)[0] if len(ttf) >= 4 else 0
                        valid_sfnt = sfnt_ver in (0x00010000, 0x4F54544F, 0x74727565)
                        resp = {
                            "ok": True,
                            "snapshot": snapshot,
                            "sfnt": {
                                "valid": valid_sfnt,
                                "byteLength": len(ttf),
                            },
                        }
                        shape_text = req.get("shape_text")
                        if isinstance(shape_text, str) and shape_text:
                            loc = req.get("shape_location")
                            shaped = shape_ttf_bytes(ttf, shape_text, location=loc)
                            resp["shaped"] = _format_shaped(shaped)
                    finally:
                        fresh.close()
                elif cmd == "close":
                    if font is not None:
                        font.close()
                        font = None
                    print(json.dumps({"ok": True}), flush=True)
                    break
                else:
                    resp = {"ok": False, "error": f"Unknown command: {cmd!r}"}
            except Exception as exc:
                resp = {
                    "ok": False,
                    "error": f"{type(exc).__name__}: {exc}",
                    "traceback": traceback.format_exc(),
                }
            print(json.dumps(resp), flush=True)
    finally:
        if font is not None:
            try:
                font.close()
            except Exception:
                pass
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
