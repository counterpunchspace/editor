#!/usr/bin/env python3
"""Build the pure-Python `counterpunch_model` wheel for Pyodide in `webapp/wheels/`.

Packages the shared pure-Python Font Object Model (`model.py`, `_backend.py`,
`_backend_pyodide.py`, `_proxies.py`) from `counterpunch-py/python/counterpunch/`
with zero native extensions so Pyodide and standalone `counterpunch-py` run the
exact same Python API classes.
"""

from __future__ import annotations

import base64
import hashlib
from pathlib import Path
import zipfile

REPO_ROOT = Path(__file__).resolve().parent.parent
SRC_DIR = REPO_ROOT / "counterpunch-py" / "python" / "counterpunch"
WHEELS_DIR = REPO_ROOT / "webapp" / "wheels"

DIST_NAME = "counterpunch_model"
VERSION = "0.1.0"
WHEEL_NAME = f"{DIST_NAME}-{VERSION}-py3-none-any.whl"
DIST_INFO = f"{DIST_NAME}-{VERSION}.dist-info"

PURE_PYTHON_FILES = [
    "_backend.py",
    "_backend_pyodide.py",
    "_proxies.py",
    "_types.py",
    "model.py",
]

INIT_PY = '''"""Pure-Python Counterpunch Font Object Model (Pyodide bundle)."""

from counterpunch.model import (
    Anchor,
    Axis,
    Component,
    Drawing,
    FeatureVariationGlyph,
    Font,
    Glyph,
    Guide,
    Instance,
    Node,
    Path,
    PathBoolean,
    PathStroke,
    PenPoint,
    Shape,
    ShapedGlyph,
    Station,
)

__all__ = [
    "Anchor",
    "Axis",
    "Component",
    "Drawing",
    "FeatureVariationGlyph",
    "Font",
    "Glyph",
    "Guide",
    "Instance",
    "Node",
    "Path",
    "PathBoolean",
    "PathStroke",
    "PenPoint",
    "Shape",
    "ShapedGlyph",
    "Station",
]
'''

METADATA = f"""Metadata-Version: 2.1
Name: {DIST_NAME}
Version: {VERSION}
Summary: Shared pure-Python Counterpunch Font Object Model for Pyodide
Requires-Python: >=3.9
"""

WHEEL_META = """Wheel-Version: 1.0
Generator: build-python-model-wheel.py
Root-Is-Purelib: true
Tag: py3-none-any
"""


def _record_line(arcname: str, data: bytes) -> str:
    digest = base64.urlsafe_b64encode(hashlib.sha256(data).digest()).rstrip(b"=").decode("ascii")
    return f"{arcname},sha256={digest},{len(data)}"


def build() -> Path:
    WHEELS_DIR.mkdir(parents=True, exist_ok=True)
    out_path = WHEELS_DIR / WHEEL_NAME

    entries: list[tuple[str, bytes]] = [
        ("counterpunch/__init__.py", INIT_PY.encode("utf-8")),
    ]
    for filename in PURE_PYTHON_FILES:
        src_path = SRC_DIR / filename
        entries.append((f"counterpunch/{filename}", src_path.read_bytes()))

    entries.append((f"{DIST_INFO}/METADATA", METADATA.encode("utf-8")))
    entries.append((f"{DIST_INFO}/WHEEL", WHEEL_META.encode("utf-8")))

    record_lines = [_record_line(name, data) for name, data in entries]
    record_lines.append(f"{DIST_INFO}/RECORD,,")
    entries.append((f"{DIST_INFO}/RECORD", ("\n".join(record_lines) + "\n").encode("utf-8")))

    with zipfile.ZipFile(out_path, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        for arcname, data in entries:
            zf.writestr(arcname, data)

    print(f"Built {out_path.relative_to(REPO_ROOT)} ({out_path.stat().st_size} bytes)")
    return out_path


if __name__ == "__main__":
    build()
