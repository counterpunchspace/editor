"""Standalone `counterpunch` CLI for headless compilation, shaping, and inspection."""

from __future__ import annotations

import argparse
import importlib
import json
from pathlib import Path
import sys
from typing import Sequence

from counterpunch.model import Font, shape_ttf_bytes


def _parse_location(raw: list[str] | None) -> dict[str, float]:
    loc: dict[str, float] = {}
    for item in raw or []:
        for part in item.split(","):
            part = part.strip()
            if not part:
                continue
            if "=" not in part:
                raise SystemExit(f"Invalid --location '{part}': expected TAG=VALUE (e.g. wght=400)")
            tag, val = part.split("=", 1)
            loc[tag.strip()] = float(val.strip())
    return loc


def _load_filter_object(spec: str) -> object:
    """Load a CompileFilter Contract 3 plugin from `module.path:ClassName`."""
    if ":" not in spec:
        raise SystemExit(f"Invalid --filter '{spec}': expected 'module.path:ClassName'")
    mod_name, attr_name = spec.split(":", 1)
    mod = importlib.import_module(mod_name)
    obj = getattr(mod, attr_name)
    return obj() if callable(obj) else obj


def _cmd_compile(args: argparse.Namespace) -> int:
    if args.cloud_room:
        font = Font.open_cloud(
            args.cloud_room,
            token=args.token,
            api_url=args.api_url,
            read_only=True,
        )
    else:
        if not args.input:
            raise SystemExit("Provide an input font path or --cloud-room <id>")
        font = Font.open(args.input, automatics=not args.no_automatics, read_only=True)

    subset = (
        [g.strip() for g in args.subset.split(",") if g.strip()]
        if args.subset
        else None
    )
    filters = [_load_filter_object(spec) for spec in (args.filter or [])]

    with font:
        ttf = font.compile(
            subset=subset,
            skip_features=args.skip_features,
            produce_varc_table=args.varc,
            feature_overlay=args.feature_overlay,
            compile_filters=filters or None,
        )

    out_path = Path(args.output)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_bytes(ttf)
    print(f"Compiled {len(ttf)} bytes -> {out_path}")
    return 0


def _cmd_shape(args: argparse.Namespace) -> int:
    ttf_bytes = Path(args.font).read_bytes()
    location = _parse_location(args.location)
    features = [f.strip() for f in (args.features or "").split(",") if f.strip()]
    shaped = shape_ttf_bytes(ttf_bytes, args.text, location=location, features=features)
    payload = [
        {
            "glyph_id": g.glyph_id,
            "glyph_name": g.glyph_name,
            "cluster": g.cluster,
            "x_advance": g.x_advance,
            "y_advance": g.y_advance,
            "x_offset": g.x_offset,
            "y_offset": g.y_offset,
        }
        for g in shaped
    ]
    print(json.dumps(payload, indent=2))
    return 0


def _cmd_info(args: argparse.Namespace) -> int:
    with Font.open(args.input, automatics=False, read_only=True) as font:
        info = {
            "family_name": font.names.family_name.as_dict(),
            "upm": font.upm,
            "axes": [
                {"tag": a.tag, "min": a.min, "default": a.default, "max": a.max}
                for a in font.axes
            ],
            "stations": [
                {"id": s.id, "name": s.name.as_dict(), "location": s.location.as_dict()}
                for s in font.stations
            ],
            "glyph_count": len(font.glyphs),
        }
    print(json.dumps(info, indent=2))
    return 0


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="counterpunch",
        description="Counterpunch headless font compiler, shaper, and inspector",
    )
    sub = parser.add_subparsers(dest="command", required=True)

    p_compile = sub.add_parser("compile", help="Compile a font source or cloud room to TTF")
    p_compile.add_argument("input", nargs="?", help="Input font source (.babelfont, .glyphs, .glyphspackage, .ufo, .designspace)")
    p_compile.add_argument("-o", "--output", required=True, help="Output .ttf file path")
    p_compile.add_argument("--subset", help="Comma-separated glyph names to subset")
    p_compile.add_argument("--skip-features", action="store_true", help="Skip OpenType feature compilation")
    p_compile.add_argument("--varc", action="store_true", help="Emit VARC table for smart components")
    p_compile.add_argument("--feature-overlay", help="Extra OpenType feature text appended for this compile only")
    p_compile.add_argument("--filter", action="append", help="CompileFilter Contract 3 plugin ('module:ClassName')")
    p_compile.add_argument("--no-automatics", action="store_true", help="Open local source without cascading automatics")
    p_compile.add_argument("--cloud-room", help="Hydrate and compile directly from a Counterpunch cloud room ID")
    p_compile.add_argument("--token", help="Counterpunch API token (defaults to COUNTERPUNCH_TOKEN env var)")
    p_compile.add_argument("--api-url", help="Override Counterpunch API base URL")
    p_compile.set_defaults(func=_cmd_compile)

    p_shape = sub.add_parser("shape", help="Shape text against a compiled TTF using harfrust")
    p_shape.add_argument("font", help="Path to compiled .ttf/.otf binary")
    p_shape.add_argument("text", help="Unicode text string to shape")
    p_shape.add_argument("--location", action="append", help="Variation coordinate(s), e.g. wght=700")
    p_shape.add_argument("--features", help="Comma-separated OpenType features, e.g. liga,-kern")
    p_shape.set_defaults(func=_cmd_shape)

    p_info = sub.add_parser("info", help="Print font metadata, axes, stations, and glyph count")
    p_info.add_argument("input", help="Input font source path")
    p_info.set_defaults(func=_cmd_info)

    return parser


def main(argv: Sequence[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    return int(args.func(args))


if __name__ == "__main__":
    raise SystemExit(main())
