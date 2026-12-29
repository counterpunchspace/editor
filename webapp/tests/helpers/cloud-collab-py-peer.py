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

import email.message
import io
import json
import math
import struct
import sys
import threading
import time
import traceback
from typing import Any
import urllib.error
import urllib.request

from counterpunch import Font, shape_ttf_bytes


class _FaultInjector:
    """Thread-safe `urllib.request.urlopen` wrapper for deterministic live
    network fault injection (`FH-11`). Safe under `ThreadPoolExecutor`.
    """

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._orig_urlopen: Any = None
        self._rules: list[dict[str, Any]] = []
        self._injected: list[dict[str, Any]] = []
        self._post_live_txn_ids: list[str] = []
        self._post_live_seqs: list[int] = []
        self._room_token_requests: int = 0
        self._room_token_outcomes: list[str] = []
        self._total_room_token_requests: int = 0
        self._total_get_glyph_live_requests: int = 0
        self._total_pack_requests: int = 0
        self._total_seed_pack_requests: int = 0

    def install(self) -> None:
        with self._lock:
            if self._orig_urlopen is not None:
                return
            self._orig_urlopen = urllib.request.urlopen
            urllib.request.urlopen = self._wrapped_urlopen

    def set_rules(self, rules: list[dict[str, Any]]) -> None:
        normalized: list[dict[str, Any]] = []
        for raw in rules:
            rule = dict(raw)
            rule["remaining"] = int(rule.get("remaining", 1))
            rule["skip_first"] = int(rule.get("skip_first", 0))
            if rule.get("method") is not None:
                rule["method"] = str(rule["method"]).upper()
            normalized.append(rule)
        with self._lock:
            self._rules = normalized
            self._injected = []
            self._post_live_txn_ids: list[str] = []
            self._post_live_seqs: list[int] = []
            self._room_token_requests = 0
            self._room_token_outcomes = []

    def get_report(self, *, clear: bool = False) -> dict[str, Any]:
        with self._lock:
            report = {
                "injected": list(self._injected),
                "postLiveTxnIds": list(self._post_live_txn_ids),
                "postLiveSeqs": list(self._post_live_seqs),
                "roomTokenRequests": self._room_token_requests,
                "roomTokenOutcomes": list(self._room_token_outcomes),
                "remainingRules": sum(
                    max(0, int(r.get("remaining", 0))) for r in self._rules
                ),
            }
            if clear:
                self._injected = []
                self._post_live_txn_ids = []
                self._post_live_seqs = []
                self._room_token_requests = 0
                self._room_token_outcomes = []
            return report

    def snapshot_traffic(self) -> dict[str, int]:
        with self._lock:
            return {
                "roomTokenRequests": self._total_room_token_requests,
                "getGlyphLiveRequests": self._total_get_glyph_live_requests,
                "packRequests": self._total_pack_requests,
                "seedPackRequests": self._total_seed_pack_requests,
            }

    def diff_traffic(self, before: dict[str, int]) -> dict[str, int]:
        after = self.snapshot_traffic()
        return {k: after[k] - before.get(k, 0) for k in after}

    def _wrapped_urlopen(self, url: Any, *args: Any, **kwargs: Any) -> Any:
        if isinstance(url, urllib.request.Request):
            req_url = url.full_url
            req_method = (url.get_method() or "GET").upper()
            req_auth = url.get_header("Authorization")
            req_body = url.data
        else:
            req_url = str(url)
            data_arg = args[0] if args else kwargs.get("data")
            req_method = "POST" if data_arg is not None else "GET"
            req_auth = None
            req_body = data_arg

        client_txn_id: str | None = None
        req_seq: int | None = None
        if req_method == "POST" and "/live" in req_url and req_body:
            try:
                raw_body = (
                    req_body.decode("utf-8")
                    if isinstance(req_body, (bytes, bytearray))
                    else str(req_body)
                )
                parsed_body = json.loads(raw_body)
                if isinstance(parsed_body, dict):
                    if isinstance(parsed_body.get("clientTransactionId"), str):
                        client_txn_id = parsed_body["clientTransactionId"]
                    raw_seq = parsed_body.get("seq")
                    if isinstance(raw_seq, int) and not isinstance(raw_seq, bool):
                        req_seq = raw_seq
            except Exception:
                client_txn_id = None
                req_seq = None

        matched_rule: dict[str, Any] | None = None
        with self._lock:
            if req_method == "POST" and "/live" in req_url:
                if client_txn_id:
                    self._post_live_txn_ids.append(client_txn_id)
                if req_seq is not None:
                    self._post_live_seqs.append(req_seq)
            if req_method == "POST" and "/room-token" in req_url:
                self._room_token_requests += 1
                self._total_room_token_requests += 1
            if req_method == "GET" and "/live" in req_url and (
                "glyph%2F" in req_url
                or "glyph%3A" in req_url
                or "/glyph/" in req_url
                or "glyph:" in req_url
            ):
                self._total_get_glyph_live_requests += 1
            if req_method == "POST" and "/pack" in req_url:
                self._total_pack_requests += 1
                if isinstance(url, urllib.request.Request):
                    ct = (url.get_header("Content-type") or "").lower()
                    if "shard-pack" in ct:
                        self._total_seed_pack_requests += 1
            for rule in self._rules:
                if int(rule.get("remaining", 0)) <= 0:
                    continue
                rule_method = rule.get("method")
                if rule_method is not None and rule_method != req_method:
                    continue
                url_contains = rule.get("url_contains")
                if url_contains is not None and str(url_contains) not in req_url:
                    continue
                if rule.get("only_stale_token"):
                    expired_auth = rule.get("_expired_auth")
                    if expired_auth is None:
                        rule["_expired_auth"] = req_auth
                    elif req_auth != expired_auth:
                        # Client refreshed to a fresh room token: expire this stale-token rule.
                        rule["remaining"] = 0
                        continue
                skip_first = int(rule.get("skip_first", 0))
                if skip_first > 0:
                    rule["skip_first"] = skip_first - 1
                    break
                rule["remaining"] = int(rule.get("remaining", 1)) - 1
                matched_rule = dict(rule)
                self._injected.append(
                    {
                        "method": req_method,
                        "url": req_url,
                        "status": matched_rule.get("status"),
                        "network_error": matched_rule.get("network_error"),
                        "clientTransactionId": client_txn_id,
                        "seq": req_seq,
                    }
                )
                break

        if matched_rule is not None:
            net_err = matched_rule.get("network_error")
            if net_err:
                msg = (
                    str(net_err)
                    if isinstance(net_err, str)
                    else "Simulated connection reset"
                )
                raise urllib.error.URLError(ConnectionResetError(msg))
            status = int(matched_rule.get("status", 503))
            body_val = matched_rule.get("body", "")
            if isinstance(body_val, (dict, list)):
                body_bytes = json.dumps(body_val).encode("utf-8")
            elif isinstance(body_val, bytes):
                body_bytes = body_val
            else:
                body_bytes = str(body_val).encode("utf-8")
            hdrs = email.message.Message()
            for k, v in (matched_rule.get("headers") or {}).items():
                hdrs[str(k)] = str(v)
            raise urllib.error.HTTPError(
                req_url,
                status,
                f"Simulated HTTP {status}",
                hdrs,
                io.BytesIO(body_bytes),
            )

        if req_method != "POST" or "/room-token" not in req_url:
            return self._orig_urlopen(url, *args, **kwargs)
        # How each token request ended: a repeat after a failed one counts as
        # a request, too, and looks like a missed coalescing without this.
        started = time.monotonic()
        outcome = "ok"
        try:
            return self._orig_urlopen(url, *args, **kwargs)
        except Exception as exc:
            outcome = f"{type(exc).__name__}: {exc}"
            raise
        finally:
            with self._lock:
                self._room_token_outcomes.append(
                    f"{outcome} ({(time.monotonic() - started) * 1000:.0f} ms)"
                )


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


def _normalize_i18n_name(raw_name: Any) -> dict[str, str] | str | None:
    if isinstance(raw_name, dict):
        cleaned = {
            str(lang): str(text)
            for lang, text in sorted(raw_name.items())
            if text is not None
        }
        return cleaned if cleaned else None
    if raw_name is not None:
        return str(raw_name)
    return None


def _normalize_location(raw_loc: Any) -> dict[str, Any]:
    if not isinstance(raw_loc, dict):
        return {}
    return {
        str(k): _round3(v)
        for k, v in sorted(raw_loc.items())
        if v is not None
    }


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


_EXCLUDED_FONT_FORMAT_SPECIFIC_KEYS = frozenset(
    {
        "com.counterpunch.cloud",
        "space.counterpunch.cloud",
        "org.context.fonteditor.display_string",
        "com.counterpunch.tabs",
        "com.schriftgestalt.Glyphs.displayStrings",
    }
)


def _normalize_format_specific(raw_fs: Any) -> dict[str, Any] | None:
    if not isinstance(raw_fs, dict):
        return None
    out: dict[str, Any] = {}
    for key in sorted(raw_fs.keys()):
        skey = str(key)
        if skey in _EXCLUDED_FONT_FORMAT_SPECIFIC_KEYS:
            continue
        val = raw_fs[key]
        if val is not None:
            out[skey] = val
    return out if out else None


def _normalize_features(
    raw_features: Any,
    feature_tag: str = "ss01",
) -> tuple[str | None, dict[str, Any]]:
    feat_obj = raw_features if isinstance(raw_features, dict) else {}
    feature_list = feat_obj.get("features") or []
    target_feature = next(
        (
            entry
            for entry in feature_list
            if isinstance(entry, list) and len(entry) >= 2 and entry[0] == feature_tag
        ),
        None,
    )
    features_code: str | None = (
        target_feature[1].get("code")
        if target_feature and isinstance(target_feature[1], dict)
        else None
    )
    feature_set = {
        "tags": [
            entry[0]
            for entry in feature_list
            if isinstance(entry, list) and len(entry) >= 1
        ],
        "code": {
            str(entry[0]): (
                entry[1].get("code")
                if isinstance(entry[1], dict) and entry[1].get("code") is not None
                else ""
            )
            for entry in feature_list
            if isinstance(entry, list) and len(entry) >= 2 and entry[0] != feature_tag
        },
        "automatic": {
            str(entry[0]): (
                bool(entry[1].get("automatic"))
                if isinstance(entry[1], dict)
                else False
            )
            for entry in feature_list
            if isinstance(entry, list) and len(entry) >= 2
        },
        "prefixes": {
            str(name): val.get("code")
            for name, val in (feat_obj.get("prefixes") or {}).items()
            if isinstance(val, dict) and val.get("code") is not None
        },
        "classes": {
            str(name): val.get("code")
            for name, val in (feat_obj.get("classes") or {}).items()
            if isinstance(val, dict) and val.get("code") is not None
        },
    }
    return features_code, feature_set


_BUILTIN_CATEGORIES = frozenset({"Base", "Mark", "Unknown", "Ligature"})


def _normalize_category(value: Any) -> Any:
    if isinstance(value, dict) and isinstance(value.get("Custom"), str):
        return {"Custom": value["Custom"]}
    if isinstance(value, str):
        return value if value in _BUILTIN_CATEGORIES else {"Custom": value}
    return "Unknown"


def _build_snapshot(
    font: Font,
    glyph_names: list[str],
    new_prefix: str = "fuzz.",
    feature_tag: str = "ss01",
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
    props: dict[str, Any] = {}
    catalog: dict[str, list[int]] = {}
    for name in all_names:
        g = raw_glyph_by_name.get(name)
        if g is None:
            glyphs[name] = None
            props[name] = None
            catalog[name] = []
            continue
        catalog[name] = sorted(int(cp) for cp in (g.get("codepoints") or []))
        layers_out: dict[str, Any] = {}
        props_layers: dict[str, list[Any]] = {}
        raw_layers = g.get("layers") or []
        for layer in raw_layers:
            layer_id = str(layer.get("id", ""))
            layers_out[layer_id] = {
                "width": _round3(layer.get("width", 0)),
                "shapes": [_shape_of(s) for s in (layer.get("shapes") or [])],
                "anchors": _anchors_of(layer.get("anchors")),
                "guides": _guides_of(layer.get("guides")),
            }
        for layer in sorted(raw_layers, key=lambda l: str(l.get("id", ""))):
            layer_id = str(layer.get("id", ""))
            master = layer.get("master")
            if layer.get("is_background") is True:
                layer_kind = "background"
            elif isinstance(master, dict) and master.get("type") is not None:
                layer_kind = str(master["type"])
            elif isinstance(master, str) and master:
                layer_kind = master
            else:
                # babelfont-rs omits `master` when it is the default `FreeFloating`
                layer_kind = "FreeFloating"
            master_id = master.get("master") if isinstance(master, dict) else None
            raw_loc = layer.get("location")
            location = (
                {str(k): _round3(v) for k, v in sorted(raw_loc.items())}
                if isinstance(raw_loc, dict)
                else None
            )
            props_layers[layer_id] = [
                layer_kind,
                master_id,
                location,
                layer.get("background_layer_id"),
            ]
        glyphs[name] = layers_out
        props[name] = {
            "category": _normalize_category(g.get("category")),
            "production_name": g.get("production_name"),
            "exported": g.get("exported") is not False,
            "layers": props_layers,
        }

    axes: list[list[Any]] = []
    for axis in raw.get("axes") or []:
        raw_map = axis.get("map")
        axis_map = (
            [
                [_round3(pair[0]), _round3(pair[1])]
                for pair in raw_map
                if isinstance(pair, (list, tuple)) and len(pair) >= 2
            ]
            if isinstance(raw_map, list) and len(raw_map) > 0
            else None
        )
        axes.append(
            [
                axis.get("tag"),
                _round3(axis.get("min")) if axis.get("min") is not None else None,
                _round3(axis.get("default")) if axis.get("default") is not None else None,
                _round3(axis.get("max")) if axis.get("max") is not None else None,
                bool(axis.get("hidden", False)),
                axis_map,
            ]
        )

    stations: list[dict[str, Any]] = []
    kerning: dict[str, dict[str, Any]] = {}
    kerning_rtl: dict[str, dict[str, Any]] = {}
    station_metrics: dict[str, dict[str, Any]] = {}
    for master in raw.get("masters") or []:
        sid = str(master.get("id", ""))
        stations.append(
            {
                "id": sid or None,
                "name": _normalize_i18n_name(master.get("name")),
                "location": _normalize_location(master.get("location")),
            }
        )
        if not sid:
            continue
        kerning[sid] = _sorted_pairs(master.get("kerning"))
        kerning_rtl[sid] = _sorted_pairs(master.get("kerning_rtl"))
        station_metrics[sid] = _normalize_metrics(master.get("metrics"))

    instances: list[dict[str, Any]] = [
        {
            "name": _normalize_i18n_name(inst.get("name")),
            "location": _normalize_location(inst.get("location")),
        }
        for inst in (raw.get("instances") or [])
    ]

    groups = {
        "first": _sorted_groups(raw.get("first_kern_groups")),
        "second": _sorted_groups(raw.get("second_kern_groups")),
    }

    names = _normalize_names(raw.get("names"))
    format_specific = _normalize_format_specific(raw.get("format_specific"))
    variation_sequences = raw.get("variation_sequences") or None
    cross_axis_mappings = raw.get("cross_axis_mappings") or None
    features_code, feature_set = _normalize_features(
        raw.get("features"), feature_tag=feature_tag
    )

    return {
        "glyphs": glyphs,
        "props": props,
        "catalog": catalog,
        "axes": axes,
        "stations": stations,
        "instances": instances,
        "kerning": kerning,
        "kerningRtl": kerning_rtl,
        "groups": groups,
        "stationMetrics": station_metrics,
        "names": names,
        "formatSpecific": format_specific,
        "variationSequences": variation_sequences,
        "crossAxisMappings": cross_axis_mappings,
        "features": features_code,
        "featureSet": feature_set,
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


def _apply_edit(
    font: Font,
    kind: str,
    params: dict[str, Any],
    skip_pull: bool,
    expect_push_error: bool = False,
    skip_push: bool = False,
) -> dict[str, Any]:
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
        managed_kg = params.get("managed_kerning_groups")
        if isinstance(managed_kg, dict):
            src_group = str(managed_kg.get("src_group", "fuzz_py_mg_src"))
            renamed_group = str(managed_kg.get("renamed_group", "fuzz_py_mg_renamed"))
            dst_group = str(managed_kg.get("dst_group", "fuzz_py_mg_dst"))
            src_glyph = str(managed_kg.get("src_glyph", "p"))
            dst_glyph = str(managed_kg.get("dst_glyph", "q"))
            redundant_right = str(managed_kg.get("redundant_right", "idotless"))
            promote_right = str(managed_kg.get("promote_right", "i"))
            group_val = int(round(float(managed_kg.get("group_value", -35))))
            promote_val = int(round(float(managed_kg.get("promote_value", -15))))

            prev_managed = bool(font.counterpunchManagesKerningGroups)
            font.setCounterpunchManagesKerningGroups(True)
            # Seed two disjoint first-side groups without clobbering existing groups.
            seed_members = {src_glyph, dst_glyph}
            groups = {}
            for existing_name, existing_members in dict(font.first_kern_groups).items():
                if existing_name in (src_group, renamed_group, dst_group):
                    continue
                filtered = [m for m in existing_members if m not in seed_members]
                if filtered:
                    groups[existing_name] = filtered
            groups[src_group] = [src_glyph]
            groups[dst_group] = [dst_glyph]
            font.first_kern_groups = groups

            # Determine the effective right-side keys if `redundant_right` or
            # `promote_right` already belong to second-side kerning groups from
            # earlier random steps. Match Rust `collect_kern_group_keys`.
            second_groups = dict(font.second_kern_groups)
            def _resolve_second_key(glyph_name: str):
                matches = sorted(
                    (
                        f"@{str(gname).lstrip('@')}",
                        [str(m) for m in (members or [])],
                    )
                    for gname, members in second_groups.items()
                    if glyph_name in (members or [])
                )
                return (matches[0][0], matches[0][1]) if matches else (glyph_name, [])

            redundant_right_key, redundant_right_members = _resolve_second_key(
                redundant_right
            )
            promoted_right_key, promote_right_members = _resolve_second_key(
                promote_right
            )

            # Clear any pre-existing pairs on our probe keys so cleanup is deterministic.
            left_probes = [f"@{dst_group}", src_glyph, dst_glyph]
            right_probes = list(
                dict.fromkeys(
                    [
                        redundant_right,
                        redundant_right_key,
                        *redundant_right_members,
                        promote_right,
                        promoted_right_key,
                        *promote_right_members,
                    ]
                )
            )
            for lp in left_probes:
                for rp in right_probes:
                    if (lp, rp) in st.kerning:
                        del st.kerning[(lp, rp)]

            st.kerning[(f"@{src_group}", redundant_right_key)] = group_val
            rename_res = font.renameKerningGroup("first", src_group, renamed_group)
            merge_res = font.mergeKerningGroups("first", renamed_group, dst_group)
            # Add a redundant exception matching @dst_group:redundant_right_key and a
            # promotable direct pair dst_glyph:promote_right -> @dst_group:promoted_right_key.
            st.kerning[(src_glyph, redundant_right)] = group_val
            st.kerning[(dst_glyph, promote_right)] = promote_val
            cleanup_res = font.cleanUpKerningPairs()
            kern_after_probe = {
                k: v
                for k, v in dict(st.kerning).items()
                if k.startswith(f"@{dst_group}:")
                or k.startswith(f"{src_glyph}:")
                or k.startswith(f"{dst_glyph}:")
            }
            detail["managedKerningGroups"] = {
                "enabled": bool(font.counterpunchManagesKerningGroups),
                "rename": rename_res,
                "merge": merge_res,
                "cleanup": cleanup_res,
                "finalGroup": dst_group,
                "groupPair": f"@{dst_group}:{redundant_right_key}",
                "promotedPair": f"@{dst_group}:{promoted_right_key}",
                "kernAfterProbe": kern_after_probe,
                "secondGroups": second_groups,
            }
            font.setCounterpunchManagesKerningGroups(prev_managed)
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
        first_kern_group = params.get("first_kern_group")
        if isinstance(first_kern_group, dict):
            gname = str(first_kern_group.get("name", ""))
            gmembers = [str(m) for m in (first_kern_group.get("members") or [])]
            if gname:
                member_set = set(gmembers)
                groups = {}
                for existing_name, existing_members in dict(
                    font.first_kern_groups
                ).items():
                    if existing_name == gname:
                        continue
                    filtered = [
                        m for m in existing_members if m not in member_set
                    ]
                    if filtered:
                        groups[existing_name] = filtered
                groups[gname] = gmembers
                font.first_kern_groups = groups
                detail["first_kern_group"] = {gname: gmembers}
        metric_key = params.get("metric_key")
        metric_value = params.get("metric_value")
        if metric_key is not None and metric_value is not None:
            st.metrics[str(metric_key)] = int(round(float(metric_value)))
            detail["metric"] = {str(metric_key): int(round(float(metric_value)))}
        designer = params.get("designer")
        if designer is not None:
            font.names.designer["dflt"] = str(designer)
            detail["designer"] = str(designer)

    elif kind == "station_lifecycle":
        action = str(params.get("action", "add_and_reinterpolate"))
        station_id = str(params["station_id"])
        if action == "add_and_reinterpolate":
            raw_loc = params.get("location") or {}
            location = {str(k): float(v) for k, v in raw_loc.items()}
            station_name = str(params.get("name", "Fuzz Py Mid"))
            template_id = params.get("metric_template_station_id")
            probe_glyph_name = str(params.get("probe_glyph", "a"))
            perturb_delta = float(params.get("perturb_delta", 77))

            st = font.addStation(
                location,
                name=station_name,
                metric_template_station_id=str(template_id) if template_id else None,
                station_id=station_id,
            )
            probe_g = font.findGlyph(probe_glyph_name)
            if probe_g is None:
                raise ValueError(
                    f"station_lifecycle: probe glyph '{probe_glyph_name}' not found"
                )
            probe_d = probe_g.findDrawingByStationId(st.id) or probe_g.findDrawingById(
                st.id
            )
            if probe_d is None:
                raise ValueError(
                    f"station_lifecycle: drawing for station '{st.id}' not found on '{probe_glyph_name}'"
                )
            width_before = _round3(probe_d.width)
            probe_d.width = float(probe_d.width) + perturb_delta
            width_perturbed = _round3(probe_d.width)
            reinterp_res = st.reinterpolateDrawings()
            probe_d_after = probe_g.findDrawingByStationId(
                st.id
            ) or probe_g.findDrawingById(st.id)
            if probe_d_after is None:
                raise ValueError(
                    f"station_lifecycle: drawing for station '{st.id}' missing after reinterpolate"
                )
            detail["addedStationId"] = st.id
            detail["location"] = _normalize_location(location)
            detail["widthBefore"] = width_before
            detail["widthPerturbed"] = width_perturbed
            detail["widthAfterReinterpolate"] = _round3(probe_d_after.width)
            detail["reinterpolateResult"] = reinterp_res
        elif action == "remove":
            remove_res = font.removeStation(station_id)
            detail["removedStationId"] = station_id
            detail["removeResult"] = remove_res
        else:
            raise ValueError(f"station_lifecycle: unknown action '{action}'")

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
        designer_dflt = params.get("designer_dflt")
        if designer_dflt is not None:
            font.names.designer["dflt"] = str(designer_dflt)
            detail["designer_dflt"] = str(designer_dflt)
        station_metric = params.get("station_metric")
        if isinstance(station_metric, dict):
            st_id = str(station_metric.get("station", "M1"))
            st_key = str(station_metric.get("key", ""))
            st_val = station_metric.get("value")
            if not st_key or st_val is None:
                raise ValueError(
                    f"concurrent_anchor_only: invalid station_metric {station_metric!r}"
                )
            st = font.findStation(st_id)
            if st is None:
                raise ValueError(
                    f"concurrent_anchor_only: station '{st_id}' not found"
                )
            st_val_int = int(round(float(st_val)))
            st.metrics[st_key] = st_val_int
            detail["station_metric"] = {
                "station": st_id,
                "key": st_key,
                "value": st_val_int,
            }

    elif kind == "dirty_pull_then_push":
        glyph_name = str(params.get("glyph", "p"))
        drawing_id = str(params.get("drawing", "M1"))
        anchor_name = str(params.get("anchor", "fuzz_py_dirty_pull"))
        ax = float(params.get("x", 240))
        ay = float(params.get("y", 520))
        g = font.findGlyph(glyph_name)
        if g is None:
            raise ValueError(f"dirty_pull_then_push: glyph '{glyph_name}' not found")
        d = g.findDrawingById(drawing_id) or g.findDrawingByStationId(drawing_id)
        if d is None:
            raise ValueError(
                f"dirty_pull_then_push: drawing '{drawing_id}' not found on '{glyph_name}'"
            )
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
        # Exercise CW-33: pull remote updates while local edits are still dirty.
        pulled = font.pull()
        detail["pulledShards"] = pulled
        g_after = font.findGlyph(glyph_name)
        d_after = (
            (
                g_after.findDrawingById(drawing_id)
                or g_after.findDrawingByStationId(drawing_id)
            )
            if g_after is not None
            else None
        )
        if d_after is None:
            raise ValueError(
                f"dirty_pull_then_push: drawing '{drawing_id}' missing after pull on '{glyph_name}'"
            )
        detail["afterPullWidth"] = _round3(d_after.width)
        detail["afterPullHasAnchor"] = any(
            a.name == anchor_name
            and _round3(a.x) == _round3(ax)
            and _round3(a.y) == _round3(ay)
            for a in d_after.anchors
        )

    else:
        raise ValueError(f"Unknown edit kind: {kind!r}")

    if skip_push:
        return {
            "ok": True,
            "push": {"pushed_shards": []},
            "detail": detail,
        }

    if expect_push_error:
        try:
            push_result = font.push()
        except (RuntimeError, PermissionError) as exc:
            return {
                "ok": True,
                "push": {"pushed_shards": []},
                "pushError": str(exc),
                "detail": detail,
            }
        return {"ok": True, "push": push_result, "detail": detail}

    push_result = font.push()
    return {"ok": True, "push": push_result, "detail": detail}


def main() -> int:
    fault_injector = _FaultInjector()
    fault_injector.install()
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
                    raw_shard_ids = req.get("shard_ids")
                    if raw_shard_ids is not None:
                        shard_ids = [str(s) for s in raw_shard_ids]
                        before_shards = set(font.cloud_shard_ids())
                        pulled = font.pull(shard_ids) if shard_ids else []
                        if "font-core" in shard_ids:
                            discovered = sorted(
                                set(font.cloud_shard_ids()) - before_shards
                            )
                            if discovered:
                                pulled = sorted(
                                    set(pulled) | set(font.pull(discovered))
                                )
                    else:
                        pulled = _pull_all_including_new_shards(font)
                    glyph_names = [str(n) for n in (req.get("glyph_names") or [])]
                    new_prefix = str(req.get("new_prefix", "fuzz."))
                    snapshot = _build_snapshot(font, glyph_names, new_prefix=new_prefix)
                    resp = {
                        "ok": True,
                        "pulledCount": len(pulled),
                        "shardIds": sorted(font.cloud_shard_ids()),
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
                        bool(req.get("expect_push_error", False)),
                        bool(req.get("skip_push", False)),
                    )
                elif cmd == "set_faults":
                    fault_injector.set_rules(list(req.get("rules") or []))
                    resp = {"ok": True}
                elif cmd == "set_part_limits":
                    import counterpunch.cloud as _cp_cloud
                    if not hasattr(_cp_cloud, "_ORIG_MAX_PART_BYTES"):
                        _cp_cloud._ORIG_MAX_PART_BYTES = _cp_cloud._MAX_PART_BYTES
                        _cp_cloud._ORIG_TARGET_PART_BYTES = _cp_cloud._TARGET_PART_BYTES
                    max_b = req.get("max_part_bytes")
                    target_b = req.get("target_part_bytes")
                    _cp_cloud._MAX_PART_BYTES = (
                        int(max_b)
                        if max_b is not None
                        else _cp_cloud._ORIG_MAX_PART_BYTES
                    )
                    _cp_cloud._TARGET_PART_BYTES = (
                        int(target_b)
                        if target_b is not None
                        else _cp_cloud._ORIG_TARGET_PART_BYTES
                    )
                    resp = {"ok": True}
                elif cmd == "get_fault_report":
                    report = fault_injector.get_report(
                        clear=bool(req.get("clear", False))
                    )
                    resp = {"ok": True, **report}
                elif cmd == "retry_push":
                    if font is None:
                        raise RuntimeError("retry_push called before open")
                    expect_err = bool(req.get("expect_push_error", False))
                    if expect_err:
                        try:
                            push_result = font.push()
                            resp = {"ok": True, "push": push_result}
                        except (RuntimeError, PermissionError) as exc:
                            resp = {
                                "ok": True,
                                "push": {"pushed_shards": []},
                                "pushError": str(exc),
                            }
                    else:
                        push_result = font.push()
                        resp = {"ok": True, "push": push_result}
                elif cmd == "fresh_verify":
                    traffic_before = fault_injector.snapshot_traffic()
                    fresh = Font.open_cloud(
                        str(req["room_id"]),
                        token=str(req["token"]),
                        api_url=str(req["api_url"]),
                        read_only=True,
                    )
                    try:
                        traffic_diff = fault_injector.diff_traffic(traffic_before)
                        glyph_names = [str(n) for n in (req.get("glyph_names") or [])]
                        new_prefix = str(req.get("new_prefix", "fuzz."))
                        snapshot = _build_snapshot(fresh, glyph_names, new_prefix=new_prefix)
                        ttf = fresh.compile()
                        sfnt_ver = struct.unpack_from(">I", ttf, 0)[0] if len(ttf) >= 4 else 0
                        valid_sfnt = sfnt_ver in (0x00010000, 0x4F54544F, 0x74727565)
                        resp = {
                            "ok": True,
                            "snapshot": snapshot,
                            "traffic": traffic_diff,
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
                elif cmd == "save_to_cloud":
                    if font is None:
                        raise RuntimeError("save_to_cloud called before open")
                    _pull_all_including_new_shards(font)
                    traffic_before = fault_injector.snapshot_traffic()
                    progress_ticks: list[dict[str, Any]] = []
                    def _on_progress(
                        phase: str, completed: int = 0, total: int = 0
                    ) -> None:
                        progress_ticks.append(
                            {
                                "phase": phase,
                                "completed": completed,
                                "total": total,
                            }
                        )
                    saved = font.save_to_cloud(
                        str(req["name"]),
                        token=str(req["token"]),
                        api_url=str(req["api_url"]),
                        progress=_on_progress,
                    )
                    traffic_diff = fault_injector.diff_traffic(traffic_before)
                    asset_id = (
                        str(saved["asset_id"])
                        if isinstance(saved, dict)
                        else str(saved)
                    )
                    shard_count = (
                        int(saved.get("shard_count", 0))
                        if isinstance(saved, dict)
                        else int(
                            progress_ticks[-1]["total"]
                            if progress_ticks
                            else 0
                        )
                    )
                    resp = {
                        "ok": True,
                        "assetId": asset_id,
                        "shardCount": shard_count,
                        "progressTickCount": len(progress_ticks),
                        "traffic": traffic_diff,
                    }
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
