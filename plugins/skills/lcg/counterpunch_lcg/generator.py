"""Shared OpenType feature generators for Latin, Cyrillic, and Greek.

Every generator reads directly from the glyph names present in the font —
no extra settings are required.
"""

from __future__ import annotations

import re
from typing import Any

_OWN = "space.counterpunch.lcg"
_DIGITS = ("zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine")
_FIG_SUFFIXES = ("lf", "tf", "osf", "tosf")
_LOCL_RE = re.compile(r"^(?P<base>.+?)\.locl(?P<tag>[A-Z]{3,4})$")
_LOCL_SCRIPT_BY_TAG = {
    "BGR": "cyrl",
    "SRB": "cyrl",
    "MKD": "cyrl",
    "RUS": "cyrl",
    "UKR": "cyrl",
    "PLK": "latn",
    "NSM": "latn",
    "NAV": "latn",
    "LVI": "latn",
    "MAH": "latn",
    "ROM": "latn",
    "MOL": "latn",
    "CAT": "latn",
    "NLD": "latn",
    "TRK": "latn",
    "AZE": "latn",
    "CRT": "latn",
    "TAT": "latn",
    "EWE": "latn",
    "URD": "arab",
    "FAR": "arab",
}
_LCG_SCRIPTS = {"Latin", "Cyrillic", "Greek"}


class _GlyphDrivenGenerator:
    """Base for generators that rebuild when glyph membership or Unicode changes."""

    EVENT_TYPES = ["glyph.unicode.changed"]
    INTENT_KEYS: list[str] = []

    def needs_rebuild(self, batch: dict[str, Any], font: Any, context: dict[str, Any]) -> bool:
        del font, context
        if batch.get("lifecycle"):
            return True
        for change in batch.get("changes") or []:
            if change.get("type") == "glyph.unicode.changed":
                return True
        return False


class LCGFiguresGenerator(_GlyphDrivenGenerator):
    generator_id = _OWN
    capability = "feature:lcg:figures"
    representations = {"lnum", "onum", "pnum", "tnum"}
    version = "1.0.0"

    def generate(self, batch: dict[str, Any], font: Any, context: dict[str, Any]) -> dict[str, Any]:
        del batch, context
        names = _glyph_name_set(font)
        present = [suffix for suffix in _FIG_SUFFIXES if f"zero.{suffix}" in names]
        if not present or "zero" not in names:
            return _empty_blocks(("lnum", "onum", "pnum", "tnum"))

        def sub_lines(src_suffix: str, dst_suffix: str) -> list[str]:
            lines: list[str] = []
            for digit in _DIGITS:
                src = f"{digit}.{src_suffix}" if src_suffix else digit
                dst = f"{digit}.{dst_suffix}" if dst_suffix else digit
                if src != dst and src in names and dst in names:
                    lines.append(f"sub {src} by {dst};")
            return lines

        lnum: list[str] = []
        onum: list[str] = []
        pnum: list[str] = []
        tnum: list[str] = []
        if "lf" in present:
            lnum.extend(sub_lines("", "lf"))
            pnum.extend(sub_lines("", "lf"))
        if "tf" in present:
            tnum.extend(sub_lines("", "tf"))
            if "lf" not in present:
                lnum.extend(sub_lines("", "tf"))
        if "osf" in present:
            onum.extend(sub_lines("", "osf"))
            if "lf" not in present:
                pnum.extend(sub_lines("", "osf"))
        if "tosf" in present:
            if "osf" not in present:
                onum.extend(sub_lines("", "tosf"))
            if "tf" not in present:
                tnum.extend(sub_lines("", "tosf"))
        if "lf" in present and "tf" in present:
            tnum.extend(sub_lines("lf", "tf"))
            pnum.extend(sub_lines("tf", "lf"))
        if "osf" in present and "tosf" in present:
            tnum.extend(sub_lines("osf", "tosf"))
            pnum.extend(sub_lines("tosf", "osf"))

        return {
            "blocks": [
                {"block": "lnum", "tag": "lnum", "code": "\n".join(_dedup(lnum))},
                {"block": "onum", "tag": "onum", "code": "\n".join(_dedup(onum))},
                {"block": "pnum", "tag": "pnum", "code": "\n".join(_dedup(pnum))},
                {"block": "tnum", "tag": "tnum", "code": "\n".join(_dedup(tnum))},
            ],
            "diagnostics": [],
        }


class LCGZeroGenerator(_GlyphDrivenGenerator):
    generator_id = _OWN
    capability = "feature:lcg:zero"
    representations = {"zero"}
    version = "1.0.0"

    def generate(self, batch: dict[str, Any], font: Any, context: dict[str, Any]) -> dict[str, Any]:
        del batch, context
        names = _glyph_name_set(font)
        lines: list[str] = []
        target = "zero.zero" if "zero.zero" in names else ("zero.slash" if "zero.slash" in names else "")
        if "zero" in names and target:
            lines.append(f"sub zero by {target};")
        for suffix in _FIG_SUFFIXES:
            src = f"zero.{suffix}"
            dst = f"zero.{suffix}.zero"
            if src in names and dst in names:
                lines.append(f"sub {src} by {dst};")
        return {
            "blocks": [{"block": "zero", "tag": "zero", "code": "\n".join(lines)}],
            "diagnostics": [],
        }


class LCGFractionsGenerator(_GlyphDrivenGenerator):
    generator_id = _OWN
    capability = "feature:lcg:fractions"
    representations = {"numr", "dnom", "frac"}
    version = "1.0.0"

    def generate(self, batch: dict[str, Any], font: Any, context: dict[str, Any]) -> dict[str, Any]:
        del batch, context
        names = _glyph_name_set(font)
        numr = [f"sub {d} by {d}.numr;" for d in _DIGITS if d in names and f"{d}.numr" in names]
        dnom = [f"sub {d} by {d}.dnom;" for d in _DIGITS if d in names and f"{d}.dnom" in names]
        frac: list[str] = []
        if numr and dnom and "fraction" in names and "slash" in names:
            d_src = [d for d in _DIGITS if d in names and f"{d}.numr" in names and f"{d}.dnom" in names]
            if d_src:
                src_cls = " ".join(d_src)
                numr_cls = " ".join(f"{d}.numr" for d in d_src)
                dnom_cls = " ".join(f"{d}.dnom" for d in d_src)
                frac = [
                    "lookup frac_slash {",
                    f"    sub [{src_cls}] slash' [{src_cls}] by fraction;",
                    "} frac_slash;",
                    "lookup frac_numr {",
                    f"    sub [{src_cls}]' fraction by [{numr_cls}];",
                    "} frac_numr;",
                    "lookup frac_dnom {",
                    f"    sub [fraction {dnom_cls}] [{src_cls}]' by [{dnom_cls}];",
                    "} frac_dnom;",
                ]
        return {
            "blocks": [
                {"block": "numr", "tag": "numr", "code": "\n".join(numr)},
                {"block": "dnom", "tag": "dnom", "code": "\n".join(dnom)},
                {"block": "frac", "tag": "frac", "code": "\n".join(frac)},
            ],
            "diagnostics": [],
        }


class LCGScriptsGenerator(_GlyphDrivenGenerator):
    generator_id = _OWN
    capability = "feature:lcg:scripts"
    representations = {"sups", "subs", "sinf"}
    version = "1.0.0"

    def generate(self, batch: dict[str, Any], font: Any, context: dict[str, Any]) -> dict[str, Any]:
        del batch, context
        names = _glyph_name_set(font)
        sups: list[str] = []
        subs: list[str] = []
        for d in _DIGITS:
            if d not in names:
                continue
            if f"{d}.sups" in names:
                sups.append(f"sub {d} by {d}.sups;")
            elif f"{d}superior" in names:
                sups.append(f"sub {d} by {d}superior;")
            if f"{d}.subs" in names:
                subs.append(f"sub {d} by {d}.subs;")
            elif f"{d}inferior" in names:
                subs.append(f"sub {d} by {d}inferior;")
        return {
            "blocks": [
                {"block": "sups", "tag": "sups", "code": "\n".join(sups)},
                {"block": "subs", "tag": "subs", "code": "\n".join(subs)},
                {"block": "sinf", "tag": "sinf", "code": "\n".join(subs)},
            ],
            "diagnostics": [],
        }


class LCGCaseGenerator(_GlyphDrivenGenerator):
    generator_id = _OWN
    capability = "feature:lcg:case"
    representations = {"case"}
    version = "1.0.0"

    def generate(self, batch: dict[str, Any], font: Any, context: dict[str, Any]) -> dict[str, Any]:
        del batch, context
        names = _glyph_name_set(font)
        lines: list[str] = []
        for name in sorted(names):
            if not name.endswith(".case"):
                continue
            base = name[:-5]
            if base and base in names:
                lines.append(f"sub {base} by {name};")
        return {
            "blocks": [{"block": "case", "tag": "case", "code": "\n".join(lines)}],
            "diagnostics": [],
        }


class LCGSmallCapsGenerator(_GlyphDrivenGenerator):
    generator_id = _OWN
    capability = "feature:lcg:smallcaps"
    representations = {"smcp", "c2sc"}
    version = "1.0.0"

    def generate(self, batch: dict[str, Any], font: Any, context: dict[str, Any]) -> dict[str, Any]:
        del batch, context
        by_name: dict[str, Any] = {}
        by_codepoint: dict[int, Any] = {}
        for glyph in _glyphs(font):
            name = _text(_field(glyph, "name"))
            if not name or name in by_name:
                continue
            by_name[name] = glyph
            cp = _first_codepoint(glyph)
            if cp is not None and cp not in by_codepoint:
                by_codepoint[cp] = glyph
        smcp: list[str] = []
        c2sc: list[str] = []
        for name in sorted(by_name):
            data = _field(by_name[name], "glyphData")
            script = _text(_field(data, "script"))
            if script not in _LCG_SCRIPTS or script == "Latin":
                # Latin small caps are emitted by counterpunch_latin:LatinSmallCapsGenerator.
                continue
            category = _text(_field(data, "general_category"))
            if category == "Ll" and not name.endswith(".sc"):
                target = f"{name}.sc"
                if target in by_name:
                    smcp.append(f"sub {name} by {target};")
            elif category == "Lu":
                lower = _one_codepoint(_text(_field(data, "lowercase")))
                lower_glyph = by_codepoint.get(lower) if lower is not None else None
                lower_name = _text(_field(lower_glyph, "name")) if lower_glyph else ""
                target = f"{lower_name}.sc" if lower_name else ""
                if target and target in by_name:
                    c2sc.append(f"sub {name} by {target};")
        return {
            "blocks": [
                {"block": "smcp", "tag": "smcp", "code": "\n".join(smcp)},
                {"block": "c2sc", "tag": "c2sc", "code": "\n".join(c2sc)},
            ],
            "diagnostics": [],
        }


class LCGLoclGenerator(_GlyphDrivenGenerator):
    """Write default-outward ``locl`` rules from ``*.locl<TAG>`` glyphs."""

    generator_id = _OWN
    capability = "feature:lcg:locl"
    representations = {"locl"}
    version = "1.0.0"

    def generate(self, batch: dict[str, Any], font: Any, context: dict[str, Any]) -> dict[str, Any]:
        del batch, context
        names = _glyph_name_set(font)
        by_script_lang: dict[tuple[str, str], list[tuple[str, str]]] = {}
        for name in sorted(names):
            match = _LOCL_RE.match(name)
            if not match:
                continue
            base = match.group("base")
            tag = match.group("tag")
            if base not in names:
                continue
            script = _LOCL_SCRIPT_BY_TAG.get(tag)
            if not script:
                script = "cyrl" if "-cy" in base else ("arab" if "-ar" in base else "latn")
            by_script_lang.setdefault((script, tag), []).append((base, name))

        lines: list[str] = []
        current_script = ""
        for script, tag in sorted(by_script_lang):
            if script != current_script:
                lines.append(f"script {script};")
                current_script = script
            ot_tag = tag.ljust(4)
            lines.append(f"language {ot_tag};")
            for base, target in by_script_lang[(script, tag)]:
                lines.append(f"    sub {base} by {target};")
        return {
            "blocks": [{"block": "locl", "tag": "locl", "code": "\n".join(lines)}],
            "diagnostics": [],
        }


def _empty_blocks(tags: tuple[str, ...]) -> dict[str, Any]:
    return {
        "blocks": [{"block": tag, "tag": tag, "code": ""} for tag in tags],
        "diagnostics": [],
    }


def _dedup(lines: list[str]) -> list[str]:
    seen: set[str] = set()
    out: list[str] = []
    for line in lines:
        if line not in seen:
            seen.add(line)
            out.append(line)
    return out


def _glyphs(font: Any) -> list[Any]:
    glyphs = _field(font, "glyphs")
    return list(glyphs) if glyphs else []


def _glyph_name_set(font: Any) -> set[str]:
    out: set[str] = set()
    for glyph in _glyphs(font):
        name = _text(_field(glyph, "name"))
        if name:
            out.add(name)
    return out


def _one_codepoint(value: str) -> int | None:
    parts = value.split()
    if len(parts) != 1:
        return None
    try:
        return int(parts[0], 16)
    except ValueError:
        return None


def _first_codepoint(glyph: Any) -> int | None:
    values = _field(glyph, "codepoints")
    if not values:
        return None
    for value in list(values):
        if isinstance(value, bool) or isinstance(value, str):
            continue
        try:
            number = int(value)
        except (TypeError, ValueError):
            continue
        if number >= 0:
            return number
    return None


def _field(obj: Any, key: str) -> Any:
    if obj is None:
        return None
    if isinstance(obj, dict):
        return obj.get(key)
    try:
        value = obj[key]
    except Exception:
        try:
            value = getattr(obj, key)
        except Exception:
            return None
    return None if value is None else value


def _text(value: Any) -> str:
    return "" if value is None else str(value)
