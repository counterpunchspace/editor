"""Comprehensive Phase 2 tests for `counterpunch-py`:
- Explicit `automatics` parameter (no default) on `Font.open()`
- Sparse in-place `.ufo` package saves (untouched `.glif` files keep exact mtime_ns)
- Cloud `yrs` hydration against `webapp/tests/fixtures/legacy-rooms/v0.4.4.documentset.json`
- Website API token Bearer auth (`COUNTERPUNCH_TOKEN` env var & explicit `token=`)
- CompileFilter Contract 3 over O(1) `font.copy()` (verified via `harfrust` shaping)
- Standalone `counterpunch` CLI (`compile`, `shape`, `info`)
"""

from __future__ import annotations

import base64
from http.server import BaseHTTPRequestHandler, HTTPServer
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import threading
import time

import counterpunch
from counterpunch import Font, shape_ttf_bytes

EDITOR_ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(EDITOR_ROOT / "tests" / "python-api-contract"))
from fixtures import make_contract_font_dict  # noqa: E402


def _write_temp_babelfont(tmpdir: Path, name: str = "contract.babelfont") -> Path:
    path = tmpdir / name
    data = make_contract_font_dict()
    # Add .notdef so fontc compiles cleanly
    data["glyphs"].insert(
        0,
        {
            "name": ".notdef",
            "category": "Base",
            "codepoints": [],
            "exported": True,
            "format_specific": {},
            "layers": [
                {
                    "id": "nd-reg",
                    "width": 500,
                    "shapes": [
                        {
                            "id": "nd-reg-p0",
                            "closed": True,
                            "nodes": [
                                {"id": "n0", "x": 50, "y": 0, "nodetype": "Line"},
                                {"id": "n1", "x": 450, "y": 0, "nodetype": "Line"},
                                {"id": "n2", "x": 450, "y": 700, "nodetype": "Line"},
                                {"id": "n3", "x": 50, "y": 700, "nodetype": "Line"},
                            ],
                        }
                    ],
                    "anchors": [],
                    "guides": [],
                    "master": {"type": "DefaultForMaster", "master": "m-reg"},
                    "is_background": False,
                    "format_specific": {},
                },
                {
                    "id": "nd-bold",
                    "width": 540,
                    "shapes": [
                        {
                            "id": "nd-bold-p0",
                            "closed": True,
                            "nodes": [
                                {"id": "n0", "x": 40, "y": 0, "nodetype": "Line"},
                                {"id": "n1", "x": 500, "y": 0, "nodetype": "Line"},
                                {"id": "n2", "x": 500, "y": 700, "nodetype": "Line"},
                                {"id": "n3", "x": 40, "y": 700, "nodetype": "Line"},
                            ],
                        }
                    ],
                    "anchors": [],
                    "guides": [],
                    "master": {"type": "DefaultForMaster", "master": "m-bold"},
                    "is_background": False,
                    "format_specific": {},
                },
            ],
        },
    )
    path.write_text(json.dumps(data), encoding="utf-8")
    return path


def test_open_requires_explicit_automatics_flag() -> None:
    with tempfile.TemporaryDirectory() as td:
        src = _write_temp_babelfont(Path(td))
        # Omitting `automatics` MUST raise TypeError
        try:
            Font.open(src)  # type: ignore[call-arg]
            raise AssertionError("Expected TypeError when automatics is omitted")
        except TypeError:
            pass

        # automatics=False -> pure data access, no cascade
        with Font.open(src, automatics=False) as f_raw:
            f_raw.findGlyph("a").findDrawingByStationId("m-reg").width = 610
            assert f_raw.findGlyph("adieresis").findDrawingByStationId("m-reg").width == 500

        # automatics=True -> full eager cascade
        with Font.open(src, automatics=True) as f_auto:
            f_auto.findGlyph("a").findDrawingByStationId("m-reg").width = 610
            assert f_auto.findGlyph("adieresis").findDrawingByStationId("m-reg").width == 610


def test_sparse_in_place_ufo_save_preserves_untouched_glifs() -> None:
    with tempfile.TemporaryDirectory() as td:
        td_path = Path(td)
        # Build a single-master font and export it as a .ufo package
        data = make_contract_font_dict()
        data["axes"] = []
        data["masters"] = [data["masters"][0]]
        data["instances"] = []
        for g in data["glyphs"]:
            g["layers"] = [g["layers"][0]]
        ufo_dir = td_path / "SparseTest.ufo"
        with Font.from_json_string(json.dumps(data), automatics=False) as init_font:
            init_font.save(ufo_dir)

        a_glif = ufo_dir / "glyphs" / "a.glif"
        v_glif = ufo_dir / "glyphs" / "V_.glif"
        assert a_glif.exists() and v_glif.exists()

        # Record mtimes and sleep briefly so any rewrite would bump mtime_ns
        a_mtime_before = a_glif.stat().st_mtime_ns
        v_mtime_before = v_glif.stat().st_mtime_ns
        v_bytes_before = v_glif.read_bytes()
        time.sleep(0.05)

        with Font.open(ufo_dir, automatics=False) as font:
            a_draw = font.findGlyph("a").drawings[0]
            a_draw.width = 575
            plan = font.save()
            assert plan is not None
            assert "a" in plan["write_glyphs"]
            assert "V" not in plan["write_glyphs"]

        assert a_glif.stat().st_mtime_ns > a_mtime_before
        assert v_glif.stat().st_mtime_ns == v_mtime_before
        assert v_glif.read_bytes() == v_bytes_before


def test_legacy_v0_4_4_cloud_room_hydration_and_compile() -> None:
    fixture_path = (
        EDITOR_ROOT / "webapp" / "tests" / "fixtures" / "legacy-rooms" / "v0.4.4.documentset.json"
    )
    payload = json.loads(fixture_path.read_text(encoding="utf-8"))
    docs = [(d["documentId"], base64.b64decode(d["bytes"])) for d in payload["documents"]]

    with Font.from_cloud_snapshot(docs, read_only=True) as cloud_font:
        assert cloud_font.names.family_name.dflt == "Legacy Room"
        assert len(cloud_font.stations) == 2
        assert cloud_font.findGlyph("A") is not None
        assert cloud_font.findGlyph("B") is not None
        assert cloud_font.findGlyph("space") is not None

        # Read-only cloud font refuses direct mutation
        try:
            cloud_font.findGlyph("A").findDrawingByStationId("m-thin").width = 999
            raise AssertionError("Expected PermissionError on read-only cloud font")
        except PermissionError:
            pass

        # Speculative copy of read-only cloud font IS editable and compiles cleanly
        with cloud_font.copy() as trial:
            trial.addGlyph(".notdef", "Base")
            ttf = trial.compile(skip_features=True)
            assert len(ttf) > 100
            shaped = shape_ttf_bytes(ttf, "AB", location={"wght": 100})
            assert len(shaped) == 2


def _encode_cpk1_pack(shards: dict[str, bytes]) -> bytes:
    import hashlib
    import struct

    parts = [b"CPK1"]
    for sid, payload in shards.items():
        id_bytes = sid.encode("utf-8")
        digest = hashlib.sha256(payload).digest()
        parts.append(struct.pack(">BBHI", 1, 0, len(id_bytes), len(payload)))
        parts.append(id_bytes)
        parts.append(digest)
        parts.append(payload)
    # END frame
    parts.append(struct.pack(">BBHI", 4, 0, 0, 4))
    parts.append(b"\x00" * 32)
    parts.append(struct.pack(">I", len(shards)))
    return b"".join(parts)


def test_cloud_open_with_api_token_env_and_explicit() -> None:
    fixture_path = (
        EDITOR_ROOT / "webapp" / "tests" / "fixtures" / "legacy-rooms" / "v0.4.4.documentset.json"
    )
    payload = json.loads(fixture_path.read_text(encoding="utf-8"))
    shards_by_id = {
        d["documentId"]: base64.b64decode(d["bytes"]) for d in payload["documents"]
    }
    expected_token = "cp_tok_test_secret_12345"
    room_token = "room_tok_signed_mock"
    pushed_updates: list[tuple[str, bytes]] = []

    class Handler(BaseHTTPRequestHandler):
        def do_POST(self) -> None:  # noqa: N802
            length = int(self.headers.get("Content-Length", "0"))
            raw_body = self.rfile.read(length)
            body = json.loads(raw_body.decode("utf-8")) if raw_body else {}

            if self.path.endswith("/room-token"):
                if self.headers.get("Authorization") != f"Bearer {expected_token}":
                    self.send_response(401)
                    self.end_headers()
                    self.wfile.write(b'{"error":"Unauthorized"}')
                    return
                port = self.server.server_address[1]
                resp = json.dumps(
                    {
                        "token": room_token,
                        "roomUrl": f"http://127.0.0.1:{port}/room/room-1",
                        "role": "viewer" if body.get("readOnly") else "owner",
                    }
                ).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                self.wfile.write(resp)
                return

            if self.path.endswith("/pack"):
                if self.headers.get("Authorization") != f"Bearer {room_token}":
                    self.send_response(403)
                    self.end_headers()
                    return
                ids = body.get("ids", [])
                pack = _encode_cpk1_pack(
                    {sid: shards_by_id[sid] for sid in ids if sid in shards_by_id}
                )
                self.send_response(200)
                self.send_header("Content-Type", "application/vnd.counterpunch.shard-pack")
                self.end_headers()
                self.wfile.write(pack)
                return

            if "/shards/" in self.path and self.path.endswith("/live"):
                if self.headers.get("Authorization") != f"Bearer {room_token}":
                    self.send_response(403)
                    self.end_headers()
                    return
                pushed_updates.append((self.path, base64.b64decode(body["update"])))
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                self.wfile.write(b'{"ok":true}')
                return

            self.send_response(404)
            self.end_headers()

        def log_message(self, format: str, *args: object) -> None:
            pass

    server = HTTPServer(("127.0.0.1", 0), Handler)
    port = server.server_address[1]
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        api_url = f"http://127.0.0.1:{port}"

        # Wrong token -> PermissionError
        try:
            Font.open_cloud("room-1", token="cp_tok_wrong", api_url=api_url, read_only=True)
            raise AssertionError("Expected PermissionError on bad token")
        except PermissionError:
            pass

        # Explicit token succeeds
        with Font.open_cloud("room-1", token=expected_token, api_url=api_url, read_only=True) as f1:
            assert f1.names.family_name.dflt == "Legacy Room"

        # COUNTERPUNCH_TOKEN env var succeeds + push() posts incremental yrs update
        old_env = os.environ.get("COUNTERPUNCH_TOKEN")
        os.environ["COUNTERPUNCH_TOKEN"] = expected_token
        try:
            with Font.open_cloud("room-1", api_url=api_url, read_only=False) as f2:
                assert f2.names.family_name.dflt == "Legacy Room"
                f2.findStation("m-thin").kerning["A:B"] = -30
                res = f2.push()
                assert "font-core" in res["pushed_shards"]
                assert len(pushed_updates) >= 1
        finally:
            if old_env is None:
                os.environ.pop("COUNTERPUNCH_TOKEN", None)
            else:
                os.environ["COUNTERPUNCH_TOKEN"] = old_env
    finally:
        server.shutdown()


def test_compile_filter_contract_3_real_object_model() -> None:
    class WidenByStationFilter:
        """Contract 3 compile filter reading whole font and mutating the O(1) copy."""

        def filter_drawing(self, drawing: counterpunch.Drawing, font: Font, ctx: counterpunch.CompileFilterContext) -> None:
            if ctx.station_id == "m-reg":
                # Proves full read access to `font` (e.g. upm) + non-destructive mutation
                if font.upm == 1000 and drawing.id == "a-reg":
                    drawing.width += 75

    with tempfile.TemporaryDirectory() as td:
        src = _write_temp_babelfont(Path(td))
        with Font.open(src, automatics=True) as font:
            ttf_plain = font.compile(subset=["a", "adieresis"], skip_features=True)
            ttf_filtered = font.compile(
                subset=["a", "adieresis"],
                skip_features=True,
                compile_filters=[WidenByStationFilter()],
            )

            # Live font MUST remain completely untouched (width still 500)
            assert font.findGlyph("a").findDrawingByStationId("m-reg").width == 500
            assert font.findGlyph("adieresis").findDrawingByStationId("m-reg").width == 500

            plain_shaped = shape_ttf_bytes(ttf_plain, "aä", location={"wght": 400})
            filt_shaped = shape_ttf_bytes(ttf_filtered, "aä", location={"wght": 400})
            assert [g.x_advance for g in plain_shaped] == [500, 500]
            # Because automatics=True ran on the compile copy, BOTH `a` and `adieresis` widened to 575!
            assert [g.x_advance for g in filt_shaped] == [575, 575]


def test_standalone_cli_compile_shape_and_info() -> None:
    cli_bin = Path(sys.executable).parent / "counterpunch"
    assert cli_bin.exists(), f"CLI entry point not found at {cli_bin}"

    with tempfile.TemporaryDirectory() as td:
        td_path = Path(td)
        src = _write_temp_babelfont(td_path)
        out_ttf = td_path / "out.ttf"

        # 1. counterpunch info
        info_proc = subprocess.run(
            [str(cli_bin), "info", str(src)],
            check=True,
            capture_output=True,
            text=True,
        )
        info = json.loads(info_proc.stdout)
        assert info["upm"] == 1000
        assert info["family_name"]["dflt"] == "ContractSans"

        # 2. counterpunch compile
        subprocess.run(
            [
                str(cli_bin),
                "compile",
                str(src),
                "-o",
                str(out_ttf),
                "--subset",
                "a,adieresis",
                "--skip-features",
            ],
            check=True,
            capture_output=True,
            text=True,
        )
        assert out_ttf.exists() and out_ttf.stat().st_size > 100

        # 3. counterpunch shape
        shape_proc = subprocess.run(
            [
                str(cli_bin),
                "shape",
                str(out_ttf),
                "aä",
                "--location",
                "wght=400",
            ],
            check=True,
            capture_output=True,
            text=True,
        )
        shaped = json.loads(shape_proc.stdout)
        assert [g["x_advance"] for g in shaped] == [500, 500]


if __name__ == "__main__":
    tests = [
        test_open_requires_explicit_automatics_flag,
        test_sparse_in_place_ufo_save_preserves_untouched_glifs,
        test_legacy_v0_4_4_cloud_room_hydration_and_compile,
        test_cloud_open_with_api_token_env_and_explicit,
        test_compile_filter_contract_3_real_object_model,
        test_standalone_cli_compile_shape_and_info,
    ]
    for fn in tests:
        fn()
        print(f"  [PASS] {fn.__name__}")
    print(f"\nAll {len(tests)} Phase 2 standalone tests passed.")
