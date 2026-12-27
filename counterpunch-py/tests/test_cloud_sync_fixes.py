"""Focused regression tests for Cycle 1 cloud sync fixes (CT-1..CT-5, CT-7)."""

from __future__ import annotations

import base64
import io
import json
from pathlib import Path
import struct
import time
import urllib.error
from typing import Any
from unittest.mock import patch

import pytest

import counterpunch as cp
from counterpunch import _core
from counterpunch.cloud import (
    CloudSession,
    PACK_FRAME_DEFERRED,
    PACK_FRAME_END,
    PACK_FRAME_RECEIPT,
    PACK_FRAME_SHARD,
    PACK_MAGIC,
    parse_cpk1_pack_with_receipts,
)

EDITOR_ROOT = Path(__file__).resolve().parents[2]


def _load_v0_4_4_docs() -> list[tuple[str, bytes]]:
    fixture_path = (
        EDITOR_ROOT / "webapp" / "tests" / "fixtures" / "legacy-rooms" / "v0.4.4.documentset.json"
    )
    payload = json.loads(fixture_path.read_text(encoding="utf-8"))
    return [(d["documentId"], base64.b64decode(d["bytes"])) for d in payload["documents"]]


def _encode_cpk1(shards: dict[str, bytes]) -> bytes:
    buf = bytearray(PACK_MAGIC)
    for sid, payload in shards.items():
        id_bytes = sid.encode("utf-8")
        buf += struct.pack(">BBHI", PACK_FRAME_SHARD, 0, len(id_bytes), len(payload))
        buf += id_bytes
        buf += b"\x00" * 32
        buf += payload
    buf += struct.pack(">BBHI", PACK_FRAME_END, 0, 0, 0)
    buf += b"\x00" * 32
    return bytes(buf)


def _make_minimal_font_json(glyph_names: tuple[str, ...] = (".notdef", "A")) -> str:
    glyphs = []
    for name in glyph_names:
        glyphs.append(
            {
                "name": name,
                "exported": True,
                "category": "Base",
                "codepoints": [65] if name == "A" else ([66] if name == "B" else []),
                "layers": [
                    {
                        "id": "m1",
                        "width": 600 if name == "A" else 500,
                        "master": {"type": "DefaultForMaster", "master": "m1"},
                        "shapes": (
                            [
                                {
                                    "closed": True,
                                    "nodes": [
                                        {"x": 50, "y": 0, "nodetype": "Line", "smooth": False},
                                        {"x": 550, "y": 0, "nodetype": "Line", "smooth": False},
                                        {"x": 300, "y": 700, "nodetype": "Line", "smooth": False},
                                    ],
                                }
                            ]
                            if name == "A"
                            else []
                        ),
                        "anchors": [],
                        "guides": [],
                    }
                ],
            }
        )
    return json.dumps(
        {
            "upm": 1000,
            "version": [1, 0],
            "date": "2026-01-01T00:00:00Z",
            "axes": [],
            "masters": [
                {
                    "id": "m1",
                    "name": {"dflt": "Regular"},
                    "location": {},
                    "metrics": {"Ascender": 800, "Descender": -200},
                    "kerning": {},
                    "guides": [],
                }
            ],
            "instances": [],
            "glyphs": glyphs,
            "features": {"classes": {}, "prefixes": {}, "features": []},
            "names": {"family_name": {"dflt": "TestCloudSync"}},
        }
    )


def _bootstrap_cloud_snapshot() -> list[tuple[str, bytes]]:
    """Build a valid initial cloud snapshot by seeding via an empty font-core + pushing."""
    # Start from a local font, build a minimal font-core update by round-tripping
    # through an existing cloud snapshot helper if available, or minimal yrs state.
    f0 = cp.Font.from_json_string(_make_minimal_font_json((".notdef", "A")))
    # Seed a minimal empty cloud snapshot with font-core and push initial edits
    # using a fresh empty yrs doc for font-core (empty bytes is valid empty Y.Doc).
    # Actually `open_cloud_document_set` requires a `font` root map in `font-core`,
    # so we reuse the existing fixture pattern from test_phase2_features if needed.
    f0.close()
    return []


def test_ct3_retry_safe_push_after_mid_push_failure() -> None:
    """If push_shard_update fails mid-push, retrying font.push() must still emit unpushed updates."""
    docs = _load_v0_4_4_docs()
    font = cp.Font.from_cloud_snapshot(docs)
    try:
        # Attach a mock live cloud session
        pushed_log: list[tuple[str, bytes]] = []
        fail_once = {"remaining": 1}

        class FakeSession:
            def fetch_pack_shards(self, shard_ids: list[str]) -> dict[str, bytes]:
                return {}

            def push_shard_update(self, shard_id: str, update_bytes: bytes) -> dict[str, object]:
                if fail_once["remaining"] > 0:
                    fail_once["remaining"] -= 1
                    raise RuntimeError("simulated 503 mid-push failure")
                pushed_log.append((shard_id, update_bytes))
                return {"ok": True}

        font._cloud_context = {"session": FakeSession(), "read_only": False}

        # Edit a glyph and font info so multiple shards are dirty
        font.glyphs["A"].drawings[0].width = 777
        font.names.family_name["dflt"] = "RetrySafeFamily"

        # First push fails mid-push
        with pytest.raises(RuntimeError, match="simulated 503"):
            font.push()

        assert pushed_log == []

        # Retry push MUST still emit the unpushed shard updates (not [])
        result = font.push()
        assert len(result["pushed_shards"]) >= 2
        assert len(pushed_log) >= 2

        # After commit, a subsequent push emits nothing
        pushed_log.clear()
        result2 = font.push()
        assert result2["pushed_shards"] == []
        assert pushed_log == []
    finally:
        font.close()


def test_ct5_pull_discovers_newly_created_remote_shards() -> None:
    """Font.pull(shard_ids=None) must discover and fetch newly created remote catalog/kerning/glyph shards."""
    docs = _load_v0_4_4_docs()
    server_shards: dict[str, bytes] = dict(docs)
    glyph_docs = [(sid, raw) for sid, raw in docs if sid.startswith("glyph:")]
    assert len(glyph_docs) >= 2

    # Simulate a Room Layout 2 server that also has catalog:0 and kerning:0 shards
    server_shards["catalog:0"] = b"fake-catalog-bytes"
    server_shards["kerning:0"] = b""

    # Open font_b with only font-core and the first glyph shard (simulating
    # remote shards created after font_b opened the room).
    initial_docs = [("font-core", server_shards["font-core"]), glyph_docs[0]]
    font_b = cp.Font.from_cloud_snapshot(initial_docs)
    try:
        assert len(font_b.glyphs) == 1
        requested_batches: list[list[str]] = []

        class DiscoverySession:
            def fetch_pack_shards(self, shard_ids: list[str]) -> dict[str, bytes]:
                requested_batches.append(list(shard_ids))
                return {sid: server_shards[sid] for sid in shard_ids if sid in server_shards}

        font_b._cloud_context = {"session": DiscoverySession(), "read_only": False}

        discovered_core = json.dumps(
            {
                "room_layout": {
                    "version": 2,
                    "catalog_buckets": 1,
                    "kerning_buckets": 1,
                    "catalog_base": 0,
                    "kerning_base": 0,
                },
                "layout_shard_ids": ["catalog:0", "kerning:0"],
                "glyph_shard_ids": [],
            }
        )
        all_glyph_ids = [sid for sid, _ in glyph_docs]

        real_apply = cp.model._core.apply_cloud_remote_updates

        def _apply_real_shards(handle: int, updates: list[tuple[str, bytes]]) -> None:
            real_apply(
                handle,
                [(sid, raw) for sid, raw in updates if sid != "catalog:0"],
            )

        with (
            patch("counterpunch.model._core.discover_cloud_core_shards", return_value=discovered_core),
            patch("counterpunch.model._core.discover_cloud_catalog_glyphs", return_value=all_glyph_ids),
            patch("counterpunch.model._core.apply_cloud_remote_updates", side_effect=_apply_real_shards),
        ):
            pulled = font_b.pull()

        assert "catalog:0" in pulled
        assert "kerning:0" in pulled
        for sid, _ in glyph_docs:
            assert sid in pulled
        assert len(font_b.glyphs) == len(glyph_docs)
        # Batch 1: known shards; Batch 2: newly discovered layout shards; Batch 3: newly discovered glyph shards
        assert len(requested_batches) == 3
        assert set(requested_batches[1]) == {"catalog:0", "kerning:0"}
        assert set(requested_batches[2]) == set(all_glyph_ids[1:])
    finally:
        font_b.close()


def test_ct5_cloud_session_proactive_refresh_and_401_retry() -> None:
    """CloudSession refreshes tokens older than 12 min and retries once on 401/403."""
    session = CloudSession(
        asset_id="asset-1",
        api_token="pat-secret",
        api_url="https://example.test",
        read_only=False,
        room_token="old-token",
        room_url="https://rooms.example.test/room/asset-1",
        room_token_acquired_at=time.monotonic() - 13 * 60.0,  # > 12 min old
    )

    acquire_calls = 0

    def fake_acquire(*, expected_old_token: str | None = None) -> None:
        nonlocal acquire_calls
        if expected_old_token is not None and session.room_token != expected_old_token:
            return
        acquire_calls += 1
        session.room_token = f"fresh-token-{acquire_calls}"
        session.room_url = "https://rooms.example.test/room/asset-1"
        session.room_token_acquired_at = time.monotonic()

    session.acquire_room_token = fake_acquire  # type: ignore[method-assign]

    # 1. Proactive refresh on fetch_pack_shards when token age > 12 min
    pack_bytes = _encode_cpk1({"font-core": b"abc"})

    class FakeResp:
        def __init__(self, body: bytes) -> None:
            self._body = body

        def read(self) -> bytes:
            return self._body

        def __enter__(self) -> FakeResp:
            return self

        def __exit__(self, *args: Any) -> None:
            pass

    with patch("urllib.request.urlopen", return_value=FakeResp(pack_bytes)):
        got = session.fetch_pack_shards(["font-core"])
    assert acquire_calls == 1
    assert got == {"font-core": b"abc"}

    # 2. Reactive 401 retry once on push_shard_update
    attempt_tokens: list[str] = []

    def fake_urlopen(req: Any, **kwargs: Any) -> FakeResp:
        attempt_tokens.append(req.get_header("Authorization"))
        if len(attempt_tokens) == 1:
            raise urllib.error.HTTPError(
                req.full_url, 401, "Unauthorized", {}, io.BytesIO(b"expired")
            )
        return FakeResp(b'{"ok": true}')

    with patch("urllib.request.urlopen", side_effect=fake_urlopen):
        resp = session.push_shard_update("font-core", b"\x00")
    assert resp == {"ok": True}
    assert acquire_calls == 2
    assert attempt_tokens == ["Bearer fresh-token-1", "Bearer fresh-token-2"]


def test_ct17_fetch_shard_updates_always_reads_glyph_live_tail() -> None:
    """CT-17: fetch_shard_updates also reads /live after throughLogId for glyph:* shards."""
    session = CloudSession(
        asset_id="asset-1",
        api_token="pat-secret",
        api_url="https://example.test",
        read_only=False,
        room_token="tok",
        room_url="https://rooms.example.test/room/asset-1",
        room_token_acquired_at=time.monotonic(),
    )
    pack_bytes = _encode_cpk1({"glyph:g-p": b"ckpt-bytes"})
    live_calls: list[tuple[str, int]] = []

    class FakeResp:
        def __init__(self, body: bytes) -> None:
            self._body = body

        def read(self) -> bytes:
            return self._body

        def __enter__(self) -> FakeResp:
            return self

        def __exit__(self, *args: Any) -> None:
            pass

    def fake_fetch_live_tail(shard_id: str, after_log_id: int = 0) -> list[bytes]:
        live_calls.append((shard_id, after_log_id))
        return [b"tail-delete-layer"]

    session.fetch_live_tail = fake_fetch_live_tail  # type: ignore[method-assign]
    with patch("urllib.request.urlopen", return_value=FakeResp(pack_bytes)):
        updates = session.fetch_shard_updates(["glyph:g-p"])

    assert live_calls == [("glyph:g-p", 0)]
    assert updates == [("glyph:g-p", b"ckpt-bytes"), ("glyph:g-p", b"tail-delete-layer")]


def test_ct18_cloud_session_retries_transient_5xx_and_network_errors() -> None:
    """CT-18: CloudSession retries transient 500/503/network errors on pack and push."""
    session = CloudSession(
        asset_id="asset-1",
        api_token="pat-secret",
        api_url="https://example.test",
        read_only=False,
        room_token="tok",
        room_url="https://rooms.example.test/room/asset-1",
        room_token_acquired_at=time.monotonic(),
    )
    pack_bytes = _encode_cpk1({"font-core": b"core-ok"})

    class FakeResp:
        def __init__(self, body: bytes) -> None:
            self._body = body
            self.headers: dict[str, str] = {}

        def read(self) -> bytes:
            return self._body

        def __enter__(self) -> FakeResp:
            return self

        def __exit__(self, *args: Any) -> None:
            pass

    calls = 0

    def flaky_pack(req: Any, **kwargs: Any) -> FakeResp:
        nonlocal calls
        calls += 1
        if calls == 1:
            raise urllib.error.HTTPError(
                req.full_url, 500, "Internal Server Error", {}, io.BytesIO(b"Network connection lost")
            )
        if calls == 2:
            raise urllib.error.URLError("connection reset")
        return FakeResp(pack_bytes)

    with (
        patch("urllib.request.urlopen", side_effect=flaky_pack),
        patch("counterpunch.cloud.time.sleep", return_value=None),
    ):
        got = session.fetch_pack_shards(["font-core"])
    assert calls == 3
    assert got == {"font-core": b"core-ok"}

    push_calls = 0

    def flaky_push(req: Any, **kwargs: Any) -> FakeResp:
        nonlocal push_calls
        push_calls += 1
        if push_calls == 1:
            raise urllib.error.HTTPError(
                req.full_url, 503, "Service Unavailable", {}, io.BytesIO(b"try again")
            )
        return FakeResp(b'{"ok": true}')

    with (
        patch("urllib.request.urlopen", side_effect=flaky_push),
        patch("counterpunch.cloud.time.sleep", return_value=None),
    ):
        resp = session.push_shard_update("font-core", b"\x00")
    assert push_calls == 2
    assert resp == {"ok": True}


def test_ct19_ct23_push_paths_and_parallel_live_tail_order() -> None:
    """CT-19: font-core push includes format_specific & glyphCatalog; CT-23: parallel fetch_live_tail preserves order."""
    session = CloudSession(
        asset_id="asset-1",
        api_token="pat-secret",
        api_url="https://example.test",
        read_only=False,
        room_token="tok",
        room_url="https://rooms.example.test/room/asset-1",
        room_token_acquired_at=time.monotonic(),
    )

    captured_body: dict[str, Any] = {}

    class FakeResp:
        def __init__(self, body: bytes) -> None:
            self._body = body
            self.headers: dict[str, str] = {}

        def read(self) -> bytes:
            return self._body

        def __enter__(self) -> FakeResp:
            return self

        def __exit__(self, *args: Any) -> None:
            pass

    def capture_push(req: Any, **kwargs: Any) -> FakeResp:
        captured_body.update(json.loads(req.data.decode("utf-8")))
        return FakeResp(b'{"ok": true}')

    with patch("urllib.request.urlopen", side_effect=capture_push):
        session.push_shard_update("font-core", b"\x00")

    paths = [c["path"] for c in captured_body["collaborationMessages"][0]["changes"]]
    assert "format_specific" in paths
    assert "glyphCatalog" in paths

    # CT-23: Parallel fetch_live_tail preserves deterministic requested order
    requested = [f"glyph:g-{i}" for i in range(6)]
    pack_bytes = _encode_cpk1({sid: f"ckpt-{sid}".encode() for sid in requested})

    def fake_tail(shard_id: str, after_log_id: int = 0) -> list[bytes]:
        return [f"tail-{shard_id}".encode()]

    session.fetch_live_tail = fake_tail  # type: ignore[method-assign]
    with patch("urllib.request.urlopen", return_value=FakeResp(pack_bytes)):
        updates = session.fetch_shard_updates(requested)

    expected = []
    for sid in requested:
        expected.append((sid, f"ckpt-{sid}".encode()))
        expected.append((sid, f"tail-{sid}".encode()))
    assert updates == expected


def test_cw18_cw19_style_name_alias_and_revision_cache() -> None:
    """CW-18: style_name aliases typographic_subfamily; CW-19: revision-keyed cache invalidates on edit."""
    font = cp.Font.from_json_string(_make_minimal_font_json((".notdef", "A")))
    try:
        font.names.style_name["dflt"] = "Semibold"
        assert font.names.style_name["dflt"] == "Semibold"
        assert font.names.typographic_subfamily["dflt"] == "Semibold"

        font.names.typographic_subfamily["dflt"] = "Bold"
        assert font.names.style_name["dflt"] == "Bold"

        # CW-19: Repeated reads hit the revision-keyed cache and invalidate on mutation
        rev0 = cp.model._core.font_revision(font._handle)
        assert font.glyphs["A"].drawings[0].width == 600
        assert font._summary_cache is not None
        assert "A" in font._glyph_cache
        assert cp.model._core.font_revision(font._handle) == rev0

        font.glyphs["A"].drawings[0].width = 720
        rev1 = cp.model._core.font_revision(font._handle)
        assert rev1 > rev0
        assert font.glyphs["A"].drawings[0].width == 720
    finally:
        font.close()


def test_cw36_parallel_live_tail_401_coalesces_room_token_refresh() -> None:
    """CW-36: Parallel fetch_live_tail workers hitting 401 coalesce into a single room-token refresh."""
    import io
    import threading
    import time
    import urllib.error

    from counterpunch.cloud import CloudSession

    session = CloudSession(
        asset_id="asset-cw36",
        api_token="api-tok",
        api_url="https://counterpunch.space",
        read_only=False,
        room_token="expired-tok",
        room_url="https://rooms.counterpunch.space/r/asset-cw36",
        room_token_acquired_at=time.monotonic(),
    )

    refresh_calls = 0
    refresh_lock = threading.Lock()
    barrier = threading.Barrier(4)

    class FakeResp:
        def __init__(self, body: bytes) -> None:
            self._body = body
            self.headers: dict[str, str] = {}

        def read(self) -> bytes:
            return self._body

        def __enter__(self) -> FakeResp:
            return self

        def __exit__(self, *args: Any) -> None:
            pass

    def fake_urlopen(req: Any, **kwargs: Any) -> FakeResp:
        nonlocal refresh_calls
        url = req.full_url
        if url.endswith("/room-token"):
            time.sleep(0.05)
            with refresh_lock:
                refresh_calls += 1
            return FakeResp(
                json.dumps(
                    {
                        "token": "fresh-tok",
                        "roomUrl": "https://rooms.counterpunch.space/r/asset-cw36",
                        "role": "editor",
                    }
                ).encode("utf-8")
            )
        auth = req.headers.get("Authorization", "")
        if auth == "Bearer expired-tok":
            barrier.wait(timeout=5)
            raise urllib.error.HTTPError(
                url, 401, "Unauthorized", {}, io.BytesIO(b"expired")
            )
        assert auth == "Bearer fresh-tok"
        return FakeResp(b'{"updates": []}')

    requested = [f"glyph:g-{i}" for i in range(4)]
    pack_bytes = _encode_cpk1({sid: f"ckpt-{sid}".encode() for sid in requested})

    def fake_urlopen_with_pack(req: Any, **kwargs: Any) -> FakeResp:
        if req.full_url.endswith("/pack"):
            return FakeResp(pack_bytes)
        return fake_urlopen(req, **kwargs)

    with patch("urllib.request.urlopen", side_effect=fake_urlopen_with_pack):
        updates = session.fetch_shard_updates(requested)

    assert refresh_calls == 1, f"expected 1 coalesced room-token refresh, got {refresh_calls}"
    assert session.room_token == "fresh-tok"
    assert len(updates) == 4


def test_ct1_cpk1_pack_parses_receipt_frame_2_and_deferred_frame_5() -> None:
    """CT-1: parse_cpk1_pack_with_receipts must decode RECEIPT (2) and DEFERRED (5) frames."""
    buf = bytearray(PACK_MAGIC)

    def push_frame(frame_type: int, shard_id: str, payload: bytes) -> None:
        id_bytes = shard_id.encode("utf-8")
        buf.extend(struct.pack(">BBHI", frame_type, 0, len(id_bytes), len(payload)))
        buf.extend(id_bytes)
        buf.extend(b"\x00" * 32)
        buf.extend(payload)

    push_frame(PACK_FRAME_SHARD, "font-core", b"core-state")
    push_frame(
        PACK_FRAME_RECEIPT,
        "font-core",
        json.dumps({"shardId": "font-core", "throughLogId": 99}).encode("utf-8"),
    )
    push_frame(
        PACK_FRAME_DEFERRED,
        "",
        json.dumps({"shardIds": ["glyph:A", "glyph:B"]}).encode("utf-8"),
    )
    push_frame(PACK_FRAME_END, "", b"")

    shards, receipts, deferred = parse_cpk1_pack_with_receipts(bytes(buf))
    assert shards == {"font-core": b"core-state"}
    assert receipts == {"font-core": 99}
    assert deferred == ["glyph:A", "glyph:B"]


def test_cw6_rebuild_automatic_composites_for_glyphs_runs_cascade() -> None:
    """CW-6: _core.rebuild_automatic_composites_for_glyphs delegates to recompose_cascade."""
    font_data = json.loads(_make_minimal_font_json((".notdef", "A")))
    # Add an automatic composite A.comp referencing A with stale width 100 (A has width 600).
    font_data["glyphs"].append(
        {
            "name": "A.comp",
            "exported": True,
            "category": "Base",
            "codepoints": [],
            "layers": [
                {
                    "id": "m1",
                    "width": 100,
                    "master": {"type": "DefaultForMaster", "master": "m1"},
                    "shapes": [
                        {
                            "reference": "A",
                            "transform": {
                                "translation": [0.0, 0.0],
                                "rotation": 0.0,
                                "scale": [1.0, 1.0],
                                "skew": [0.0, 0.0],
                                "t_center": [0.0, 0.0],
                            },
                            "format_specific": {
                                "com.schriftgestalt.Glyphs.alignment": 1,
                            },
                        }
                    ],
                    "anchors": [],
                    "guides": [],
                }
            ],
        }
    )
    font = cp.Font.from_json_string(json.dumps(font_data), automatics=False)
    try:
        assert font.glyphs["A.comp"].drawings[0].width == 100
        mutated = _core.rebuild_automatic_composites_for_glyphs(font._handle, ["A"])
        assert "A.comp" in mutated
        assert font.glyphs["A.comp"].drawings[0].width == 600
    finally:
        font.close()


def test_ct12_split_push_shard_update_sets_part_metadata_and_final_glyph_revision() -> None:
    """CT-12: Oversized glyph shard push sets part metadata on leading parts and glyphRevision only on final part."""
    session = CloudSession(
        asset_id="asset-ct12",
        api_token="tok",
        api_url="https://counterpunch.space",
        read_only=False,
        room_token="room-tok",
        room_url="https://rooms.counterpunch.space/r/asset-ct12",
        room_token_acquired_at=time.monotonic(),
    )
    posted: list[dict[str, Any]] = []

    class FakeResp:
        headers: dict[str, str] = {}

        def read(self) -> bytes:
            return b'{"ok": true}'

        def __enter__(self) -> FakeResp:
            return self

        def __exit__(self, *args: Any) -> None:
            pass

    def fake_urlopen(req: Any, **kwargs: Any) -> FakeResp:
        posted.append(json.loads(req.data.decode("utf-8")))
        return FakeResp()

    oversized = b"\x01" * (1048576 + 10)
    with (
        patch.object(_core, "split_yjs_update", return_value=[b"part-0", b"part-1", b"part-2"]),
        patch("urllib.request.urlopen", side_effect=fake_urlopen),
    ):
        session.push_shard_update("glyph:g-big", oversized)

    assert len(posted) == 3
    final_env = posted[2]["collaborationMessages"][0]
    base_txn_id = final_env["transactionId"]
    assert "part" not in final_env
    assert final_env["glyphRevision"] == base_txn_id
    assert posted[2]["clientTransactionId"] == base_txn_id

    for idx in (0, 1):
        env = posted[idx]["collaborationMessages"][0]
        assert env["transactionId"] == f"{base_txn_id}#part-{idx + 1}/3"
        assert posted[idx]["clientTransactionId"] == env["transactionId"]
        assert env["part"] == {
            "index": idx,
            "total": 3,
            "of": base_txn_id,
        }
        assert "transactionId" not in env["part"]
        assert "glyphRevision" not in env


def test_ct17_retryable_409_tail_full_reuses_seq_and_permanent_409_or_broken_journal_fails_fast() -> None:
    """CT-17: Retry 409 tail_full/retryable=true reusing same seq; never retry permanent 409/broken_journal."""
    import io
    import time
    import urllib.error
    from unittest.mock import patch

    from counterpunch.cloud import CloudSession

    session = CloudSession(
        asset_id="asset-ct17",
        api_token="api-tok",
        api_url="https://counterpunch.space",
        read_only=False,
        room_token="tok",
        room_url="https://rooms.counterpunch.space/r/asset-ct17",
        room_token_acquired_at=time.monotonic(),
    )

    class FakeResp:
        headers: dict[str, str] = {}

        def read(self) -> bytes:
            return b'{"ok":true}'

        def __enter__(self) -> FakeResp:
            return self

        def __exit__(self, *args: Any) -> None:
            pass

    # 1. Retryable 409 tail_full succeeds on retry and reuses exact same seq.
    seen_seqs: list[int] = []

    def fake_tail_full(req: Any, **kwargs: Any) -> FakeResp:
        body = json.loads(req.data.decode("utf-8"))
        seen_seqs.append(body["seq"])
        if len(seen_seqs) == 1:
            raise urllib.error.HTTPError(
                req.full_url,
                409,
                "Conflict",
                {},
                io.BytesIO(b'{"code":"tail_full","retryable":true}'),
            )
        return FakeResp()

    with (
        patch("urllib.request.urlopen", side_effect=fake_tail_full),
        patch("time.sleep", return_value=None),
    ):
        session.push_shard_update("glyph:g-1", b"upd")
    assert seen_seqs == [1, 1]
    assert not session._inflight_push_seq

    # 2. Permanent 409 (clock_gap) must NOT retry, and subsequent caller retry reuses cached seq=2.
    calls_perm_409: list[int] = []

    def fake_perm_409(req: Any, **kwargs: Any) -> FakeResp:
        body = json.loads(req.data.decode("utf-8"))
        calls_perm_409.append(body["seq"])
        raise urllib.error.HTTPError(
            req.full_url,
            409,
            "Conflict",
            {},
            io.BytesIO(b'{"code":"clock_gap","retryable":false}'),
        )

    with (
        patch("urllib.request.urlopen", side_effect=fake_perm_409),
        patch("time.sleep", return_value=None),
    ):
        with pytest.raises(RuntimeError, match="clock_gap"):
            session.push_shard_update("glyph:g-2", b"upd2")
    assert calls_perm_409 == [2]

    # Retry on same shard reuses seq=2 until acked.
    seen_retry: list[int] = []

    def fake_ack(req: Any, **kwargs: Any) -> FakeResp:
        seen_retry.append(json.loads(req.data.decode("utf-8"))["seq"])
        return FakeResp()

    with patch("urllib.request.urlopen", side_effect=fake_ack):
        session.push_shard_update("glyph:g-2", b"upd2")
    assert seen_retry == [2]

    # 3. 500 broken_journal must NOT retry.
    broken_calls = 0

    def fake_broken_journal(req: Any, **kwargs: Any) -> FakeResp:
        nonlocal broken_calls
        broken_calls += 1
        raise urllib.error.HTTPError(
            req.full_url,
            500,
            "Internal Server Error",
            {},
            io.BytesIO(b'{"code":"broken_journal","retryable":false}'),
        )

    with (
        patch("urllib.request.urlopen", side_effect=fake_broken_journal),
        patch("time.sleep", return_value=None),
    ):
        with pytest.raises(RuntimeError, match="broken_journal"):
            session.push_shard_update("glyph:g-3", b"upd3")
    assert broken_calls == 1


def test_ct21_inflight_push_seq_reuses_txn_id_on_same_payload_and_mints_fresh_on_new_payload() -> None:
    """CT-21: Same payload retry reuses (seq, txn_id); different payload reuses seq with fresh txn_id."""
    import io
    import time
    import urllib.error
    from unittest.mock import patch

    from counterpunch.cloud import CloudSession

    session = CloudSession(
        asset_id="asset-ct21",
        api_token="api-tok",
        api_url="https://counterpunch.space",
        read_only=False,
        room_token="tok",
        room_url="https://rooms.counterpunch.space/r/asset-ct21",
        room_token_acquired_at=time.monotonic(),
    )

    class FakeResp:
        headers: dict[str, str] = {}

        def read(self) -> bytes:
            return b'{"ok":true}'

        def __enter__(self) -> FakeResp:
            return self

        def __exit__(self, *args: Any) -> None:
            pass

    seen: list[tuple[int, str]] = []

    def fail_once_perm(req: Any, **kwargs: Any) -> FakeResp:
        body = json.loads(req.data.decode("utf-8"))
        seen.append((body["seq"], body["clientTransactionId"]))
        raise urllib.error.HTTPError(
            req.full_url,
            409,
            "Conflict",
            {},
            io.BytesIO(b'{"code":"clock_gap","retryable":false}'),
        )

    def ack_req(req: Any, **kwargs: Any) -> FakeResp:
        body = json.loads(req.data.decode("utf-8"))
        seen.append((body["seq"], body["clientTransactionId"]))
        return FakeResp()

    # 1. Fail on payload A -> caches (seq=1, txn_A, sha_A).
    with patch("urllib.request.urlopen", side_effect=fail_once_perm):
        with pytest.raises(RuntimeError, match="clock_gap"):
            session._push_single_shard_update("glyph:g-1", b"payload-A", base_txn_id="txn-orig")
    assert seen == [(1, "txn-orig")]

    # 2. Retry with SAME payload A (base_txn_id=None) -> must keep cached txn-orig & seq=1!
    with patch("urllib.request.urlopen", side_effect=fail_once_perm):
        with pytest.raises(RuntimeError, match="clock_gap"):
            session._push_single_shard_update("glyph:g-1", b"payload-A")
    assert seen[-1] == (1, "txn-orig")

    # 3. Retry with DIFFERENT payload B -> CT-30: must allocate fresh seq=2 and fresh txn_id, and clear on ack.
    with patch("urllib.request.urlopen", side_effect=ack_req):
        session._push_single_shard_update("glyph:g-1", b"payload-B")
    assert seen[-1][0] == 2
    assert seen[-1][1] != "txn-orig"
    assert not session._inflight_push_seq


def test_ct26_multipart_retry_skips_acked_parts_and_reuses_base_txn_id() -> None:
    """CT-26: Multipart retry skips already-acked leading parts, reuses base_txn_id, and resets on changed hashes."""
    import io
    import time
    import urllib.error
    from unittest.mock import patch

    from counterpunch import _core
    from counterpunch.cloud import CloudSession

    session = CloudSession(
        asset_id="asset-ct26",
        api_token="api-tok",
        api_url="https://counterpunch.space",
        read_only=False,
        room_token="tok",
        room_url="https://rooms.counterpunch.space/r/asset-ct26",
        room_token_acquired_at=time.monotonic(),
    )

    class FakeResp:
        headers: dict[str, str] = {}

        def read(self) -> bytes:
            return b'{"ok":true}'

        def __enter__(self) -> FakeResp:
            return self

        def __exit__(self, *args: Any) -> None:
            pass

    posted: list[dict[str, Any]] = []
    fail_on_call = {2}  # Fail part 1 (second HTTP call) on first attempt.
    call_count = 0

    def fake_urlopen(req: Any, **kwargs: Any) -> FakeResp:
        nonlocal call_count
        call_count += 1
        body = json.loads(req.data.decode("utf-8"))
        posted.append(body)
        if call_count in fail_on_call:
            raise urllib.error.HTTPError(
                req.full_url,
                409,
                "Conflict",
                {},
                io.BytesIO(b'{"code":"clock_gap","retryable":false}'),
            )
        return FakeResp()

    oversized = b"\x02" * (1048576 + 10)
    parts_v1 = [b"p0", b"p1", b"p2"]

    # Attempt 1: part 0 acks, part 1 fails with non-retryable 409.
    with (
        patch.object(_core, "split_yjs_update", return_value=parts_v1),
        patch("urllib.request.urlopen", side_effect=fake_urlopen),
    ):
        with pytest.raises(RuntimeError, match="clock_gap"):
            session.push_shard_update("glyph:g-mp", oversized)

    assert len(posted) == 2
    base_txn_id = posted[0]["collaborationMessages"][0]["part"]["of"]
    assert posted[0]["seq"] == 1
    assert posted[1]["seq"] == 2

    # Attempt 2 (same parts): must skip part 0, resume at part 1 with SAME seq=2 and SAME base_txn_id, then send part 2.
    with (
        patch.object(_core, "split_yjs_update", return_value=parts_v1),
        patch("urllib.request.urlopen", side_effect=fake_urlopen),
    ):
        session.push_shard_update("glyph:g-mp", oversized)

    assert len(posted) == 4  # Only part 1 retry + part 2 sent (part 0 skipped!)
    assert posted[2]["seq"] == 2
    assert posted[2]["collaborationMessages"][0]["part"] == {
        "index": 1,
        "total": 3,
        "of": base_txn_id,
    }
    assert posted[3]["seq"] == 3
    assert posted[3]["clientTransactionId"] == base_txn_id
    assert posted[3]["collaborationMessages"][0]["glyphRevision"] == base_txn_id
    assert not session._inflight_multipart

    # Attempt 3: fail part 1 of a new multipart batch, then change payload hashes -> must restart at part 0 with fresh base_txn_id.
    posted.clear()
    call_count = 0
    with (
        patch.object(_core, "split_yjs_update", return_value=[b"q0", b"q1"]),
        patch("urllib.request.urlopen", side_effect=fake_urlopen),
    ):
        with pytest.raises(RuntimeError, match="clock_gap"):
            session.push_shard_update("glyph:g-mp", oversized)
    old_txn = posted[0]["collaborationMessages"][0]["part"]["of"]

    posted.clear()
    fail_on_call.clear()
    with (
        patch.object(_core, "split_yjs_update", return_value=[b"r0", b"r1"]),
        patch("urllib.request.urlopen", side_effect=fake_urlopen),
    ):
        session.push_shard_update("glyph:g-mp", oversized)
    assert len(posted) == 2  # Restarted at part 0!
    new_txn = posted[0]["collaborationMessages"][0]["part"]["of"]
    assert new_txn != old_txn
    assert not session._inflight_multipart


def test_ct27_module_part_constants_and_stale_inflight_purge() -> None:
    """CT-27: Hoisted part constants, stale multipart purge on single-part/mismatch, and base_txn_id guard."""
    import io
    import time
    import urllib.error
    from unittest.mock import patch

    from counterpunch import _core, cloud
    from counterpunch.cloud import CloudSession

    assert cloud._MAX_PART_BYTES == 1048576 - 1024
    assert cloud._TARGET_PART_BYTES == 1048576 // 2

    session = CloudSession(
        asset_id="asset-ct27",
        api_token="api-tok",
        api_url="https://counterpunch.space",
        read_only=False,
        room_token="tok",
        room_url="https://rooms.counterpunch.space/r/asset-ct27",
        room_token_acquired_at=time.monotonic(),
    )

    class FakeResp:
        headers: dict[str, str] = {}

        def read(self) -> bytes:
            return b'{"ok":true}'

        def __enter__(self) -> FakeResp:
            return self

        def __exit__(self, *args: Any) -> None:
            pass

    posted: list[dict[str, Any]] = []
    should_fail = True

    def fake_urlopen(req: Any, **kwargs: Any) -> FakeResp:
        body = json.loads(req.data.decode("utf-8"))
        posted.append(body)
        if should_fail:
            raise urllib.error.HTTPError(
                req.full_url,
                409,
                "Conflict",
                {},
                io.BytesIO(b'{"code":"clock_gap","retryable":false}'),
            )
        return FakeResp()

    # 1. Overriding _MAX_PART_BYTES triggers split on small payload and leaves stale multipart state on failure.
    with (
        patch.object(cloud, "_MAX_PART_BYTES", 8),
        patch.object(cloud, "_TARGET_PART_BYTES", 4),
        patch.object(_core, "split_yjs_update", return_value=[b"aaaa", b"bbbb"]),
        patch("urllib.request.urlopen", side_effect=fake_urlopen),
    ):
        with pytest.raises(RuntimeError, match="clock_gap"):
            session.push_shard_update("glyph:g-27", b"1234567890")
    assert ("glyph:g-27", 2) in session._inflight_multipart
    assert ("glyph:g-27", 0, 2) in session._inflight_push_seq

    # 2. Subsequent single-part push on same shard purges stale multipart entries cleanly.
    should_fail = False
    with patch("urllib.request.urlopen", side_effect=fake_urlopen):
        session.push_shard_update("glyph:g-27", b"small")
    assert not session._inflight_multipart
    assert not any(k[0] == "glyph:g-27" and k[2] > 1 for k in session._inflight_push_seq)

    # 3. Different explicit base_txn_id does NOT reuse stale cached txn_id.
    should_fail = True
    posted.clear()
    with patch("urllib.request.urlopen", side_effect=fake_urlopen):
        with pytest.raises(RuntimeError, match="clock_gap"):
            session._push_single_shard_update("glyph:g-27", b"same", base_txn_id="txn-1")
    should_fail = False
    with patch("urllib.request.urlopen", side_effect=fake_urlopen):
        session._push_single_shard_update("glyph:g-27", b"same", base_txn_id="txn-2")
    assert posted[0]["clientTransactionId"] == "txn-1"
    assert posted[1]["clientTransactionId"] == "txn-2"
    assert posted[1]["seq"] == posted[0]["seq"] + 1


def test_cw112_pen_points_preserve_t_1_prog_and_reindex_on_resort() -> None:
    """CW-112: `_raw_pen_points` keeps t=1.0 and progIn/progOut; `PenPoint._update` updates `_index` on re-sort."""
    from counterpunch.model import Node, PenPoint

    class FakeNode(Node):
        def __init__(self) -> None:
            self._specs: list[dict[str, Any]] = [
                {"t": 0.2, "width": 30.0, "progIn": 0.5, "progOut": 2.5},
                {"t": 1.0, "width": 80.0, "progIn": 1.0, "progOut": 3.0},
            ]

        def _data(self) -> dict[str, Any]:
            return {
                "format_specific": {
                    "com.schriftgestalt.Glyphs.userData": {
                        "penPoints": [dict(s) for s in self._specs],
                    }
                }
            }

        def _write_pen_points(self, specs: list[dict[str, Any]]) -> None:
            self._specs = sorted((dict(s) for s in specs), key=lambda e: float(e.get("t", 0.0)))

    node = FakeNode()
    raw = node._raw_pen_points()
    assert len(raw) == 2
    assert raw[0]["t"] == 0.2
    assert raw[0]["progIn"] == 0.5
    assert raw[0]["progOut"] == 2.5
    assert raw[1]["t"] == 1.0  # Not clamped to 0.999999
    assert "progIn" not in raw[1]  # Default 1.0 omitted
    assert raw[1]["progOut"] == 3.0

    # Mutating t so the first PenPoint moves past the second must update `_index` to follow it.
    pp = PenPoint(node, 0)
    pp.t = 0.8
    assert pp._index == 0
    pp._update(t=1.0)
    # Now both have t=1.0; moving the second (index 1) to t=0.1 puts it at index 0.
    pp2 = PenPoint(node, 1)
    pp2.t = 0.1
    assert pp2._index == 0
    assert pp2.t == 0.1
    assert pp2.width == 80.0
    assert pp2.progOut == 3.0
    # Subsequent edit on pp2 mutates the moved point, not the other one!
    pp2.width = 95.0
    assert node._raw_pen_points()[0]["width"] == 95.0
    assert node._raw_pen_points()[1]["width"] == 30.0


def test_ct96_fetch_pack_raises_on_no_progress_deferred_loop() -> None:
    """CT-96: `_fetch_pack_with_receipts` breaks out with RuntimeError when server defers entire batch with no progress."""
    import time
    from unittest.mock import patch

    from counterpunch import cloud
    from counterpunch.cloud import CloudSession

    session = CloudSession(
        asset_id="asset-ct96",
        api_token="api-tok",
        api_url="https://counterpunch.space",
        read_only=False,
        room_token="tok",
        room_url="https://rooms.counterpunch.space/r/asset-ct96",
        room_token_acquired_at=time.monotonic(),
    )

    with (
        patch.object(session, "_request_with_retry", return_value=(b"CPK1", {})),
        patch.object(
            cloud,
            "parse_cpk1_pack_with_receipts",
            return_value=({}, {}, ["glyph:a", "glyph:b"]),
        ),
    ):
        with pytest.raises(RuntimeError, match="made no progress"):
            session._fetch_pack_with_receipts(["glyph:a", "glyph:b"])


def test_glyph_pack_receipt_skips_redundant_live_tail_while_non_glyph_reads_live() -> None:
    """Glyph shards returned with a CPK1 receipt skip /live (avoiding per-glyph DO wakeups), while non-glyph shards still read /live."""
    session = CloudSession(
        asset_id="asset-receipt-skip",
        api_token="api-tok",
        api_url="https://counterpunch.space",
        read_only=True,
        room_token="tok",
        room_url="https://rooms.counterpunch.space/r/asset-receipt-skip",
        room_token_acquired_at=time.monotonic(),
    )
    live_calls: list[tuple[str, int]] = []

    def fake_live_tail(shard_id: str, after_log_id: int = 0) -> list[bytes]:
        live_calls.append((shard_id, after_log_id))
        return []

    session.fetch_live_tail = fake_live_tail  # type: ignore[method-assign]
    with patch.object(
        session,
        "_fetch_pack_with_metadata",
        return_value=(
            {"font-core": b"core", "glyph:g1": b"g1", "glyph:g2": b"g2"},
            {"font-core": 5, "glyph:g1": 0},  # glyph:g2 has no receipt
            False,
        ),
    ):
        updates = session.fetch_shard_updates(["font-core", "glyph:g1", "glyph:g2"])

    assert ("font-core", 5) in live_calls
    assert ("glyph:g2", 0) in live_calls
    assert all(sid != "glyph:g1" for sid, _ in live_calls)
    assert updates == [("font-core", b"core"), ("glyph:g1", b"g1"), ("glyph:g2", b"g2")]

    # When X-Cloud-Pack: 1 is present, all returned glyph:* shards skip /live even without receipts.
    live_calls.clear()
    with patch.object(
        session,
        "_fetch_pack_with_metadata",
        return_value=(
            {"font-core": b"core", "glyph:g1": b"g1", "glyph:g2": b"g2"},
            {"font-core": 5},
            True,
        ),
    ):
        updates2 = session.fetch_shard_updates(["font-core", "glyph:g1", "glyph:g2"])

    assert live_calls == [("font-core", 5)]
    assert updates2 == [("font-core", b"core"), ("glyph:g1", b"g1"), ("glyph:g2", b"g2")]


def test_seed_pack_codec_partition_and_progress_bar() -> None:
    """CPK1 seed pack encoder/parser, large-shard exclusive partitioning, and progress bar formatting."""
    from counterpunch.cloud import (
        CloudProgressReporter,
        LARGE_SHARD_BYTES,
        _partition_seed_packs,
        encode_cpk1_seed_pack,
        parse_cpk1_seed_response,
    )

    packed = encode_cpk1_seed_pack([("font-core", b"abc"), ("glyph:g1", b"xyz")])
    assert packed.startswith(PACK_MAGIC)

    # Parse a synthetic CPK1 seed response with receipts + deferred.
    resp_buf = bytearray(PACK_MAGIC)
    for ftype, sid, payload in [
        (PACK_FRAME_RECEIPT, "font-core", json.dumps({"shardId": "font-core", "checkpointLogId": 0}).encode()),
        (PACK_FRAME_DEFERRED, "", json.dumps({"shardIds": ["glyph:g1"]}).encode()),
        (PACK_FRAME_END, "", b""),
    ]:
        id_b = sid.encode("utf-8")
        resp_buf += struct.pack(">BBHI", ftype, 0, len(id_b), len(payload))
        resp_buf += id_b + (b"\x00" * 32) + payload
    receipts, deferred = parse_cpk1_seed_response(bytes(resp_buf))
    assert "font-core" in receipts
    assert deferred == ["glyph:g1"]

    # Partition keeps >= 1 MiB shards exclusive.
    packs = _partition_seed_packs(
        [("font-core", b"a" * 100), ("glyph:big", b"b" * LARGE_SHARD_BYTES), ("glyph:small", b"c" * 100)]
    )
    assert any(len(p) == 1 and p[0][0] == "glyph:big" for p in packs)

    # Progress bar renders to stream cleanly.
    buf = io.StringIO()
    rep = CloudProgressReporter("Seeding cloud font", True, stream=buf)
    rep.update("Uploading shards…", 50, 100)
    rep.finish("Seeded", 100)
    out = buf.getvalue()
    assert "Seeding cloud font" in out
    assert "50%" in out
    assert "100%" in out


def test_export_cloud_seed_document_set_round_trip() -> None:
    """Rust export_cloud_seed_document_set produces a valid Room Layout 2 set that round-trips cleanly."""
    font = cp.Font.from_json_string(_make_minimal_font_json((".notdef", "A", "B")))
    try:
        font.findStation("m1").kerning["A:B"] = -45
        shards = [(sid, bytes(b)) for sid, b in _core.export_cloud_seed_document_set(font._handle, False)]
        shard_ids = {sid for sid, _ in shards}
        assert "font-core" in shard_ids
        assert "font-deps" in shard_ids
        assert "features" in shard_ids
        assert "catalog:0" in shard_ids
        assert "kerning:0" in shard_ids
        assert sum(1 for sid in shard_ids if sid.startswith("glyph:")) == 3

        with cp.Font.from_cloud_snapshot(shards) as rt:
            assert len(rt.glyphs) == 3
            assert rt.glyphs["A"].drawings[0].width == 600
            assert len(rt.glyphs["A"].drawings[0].shapes) == 1
            assert rt.findStation("m1").kerning["A:B"] == -45
    finally:
        font.close()


def test_ct5_partition_seed_packs_accounts_for_cpk1_framing_overhead() -> None:
    """CT-5: _partition_seed_packs accounts for CPK1 44-byte header/trailer + 40+id_len per frame."""
    from counterpunch.cloud import (
        PACK_FRAME_OVERHEAD_BYTES,
        PACK_OVERHEAD_BYTES,
        _partition_seed_packs,
    )

    # Choose a tight max_bytes cap so raw payload sums would fit in 1 pack,
    # while wire size with CPK1 framing overhead must split across packs.
    shards = [(f"glyph:unicodé-{i:04d}", b"x" * 100) for i in range(40)]
    max_bytes = 2000
    packs = _partition_seed_packs(shards, lanes=1, max_bytes=max_bytes)
    assert len(packs) > 1
    flattened = [sid for pack in packs for sid, _ in pack]
    assert flattened == [sid for sid, _ in shards]
    for pack in packs:
        wire_size = PACK_OVERHEAD_BYTES + sum(
            PACK_FRAME_OVERHEAD_BYTES + len(sid.encode("utf-8")) + len(payload)
            for sid, payload in pack
        )
        assert wire_size <= max_bytes


def test_ct5_seed_shards_retries_or_raises_on_unattested_shards() -> None:
    """CT-5: seed_shards must never silently succeed when non-deferred shards lack attestation."""
    from counterpunch.cloud import CloudSession

    # Case 1: Server omits a shard without deferring it, then attests it on retry.
    session = CloudSession(
        asset_id="asset-1",
        api_token="tok",
        api_url="https://example.test",
        read_only=False,
        room_token="rtok",
        room_url="https://rooms.example.test/room/asset-1",
        room_token_acquired_at=1e12,
    )
    calls: list[list[str]] = []

    def _upload_partial_then_complete(pack: list[tuple[str, bytes]]):
        sids = [sid for sid, _ in pack]
        calls.append(sids)
        if len(calls) == 1:
            # Attest only the first shard; silently omit the rest (deferred=[])
            return {sids[0]: {"shardId": sids[0]}}, []
        return {sid: {"shardId": sid} for sid in sids}, []

    with patch.object(session, "_upload_one_seed_pack", side_effect=_upload_partial_then_complete):
        attested = session.seed_shards(
            [("font-core", b"1"), ("glyph:g1", b"2")],
            progress=False,
        )
    assert set(attested.keys()) == {"font-core", "glyph:g1"}
    assert len(calls) == 2

    # Case 2: Server silently drops a shard permanently -> must raise RuntimeError.
    session2 = CloudSession(
        asset_id="asset-2",
        api_token="tok",
        api_url="https://example.test",
        read_only=False,
        room_token="rtok",
        room_url="https://rooms.example.test/room/asset-2",
        room_token_acquired_at=1e12,
    )

    def _upload_drops_g1(pack: list[tuple[str, bytes]]):
        return {sid: {"shardId": sid} for sid, _ in pack if sid != "glyph:g1"}, []

    with patch.object(session2, "_upload_one_seed_pack", side_effect=_upload_drops_g1):
        with pytest.raises(RuntimeError, match="unattested"):
            session2.seed_shards(
                [("font-core", b"1"), ("glyph:g1", b"2")],
                progress=False,
            )


def test_ct5_save_to_cloud_does_not_corrupt_state_on_failure_and_attaches_on_success() -> None:
    """CT-5: Font.save_to_cloud exports with attach=False first and only swaps/attaches on success."""
    from counterpunch import _core
    import counterpunch.cloud as cloud_mod

    font = cp.Font.from_json_string(_make_minimal_font_json((".notdef", "A")))
    try:
        original_handle = font._handle
        original_backend = font._backend
        export_calls: list[tuple[int, bool]] = []
        fake_shards = [("font-core", b"core-bytes"), ("glyph:g1", b"g1-bytes")]

        def _fake_export(handle: int, attach: bool):
            export_calls.append((handle, attach))
            return fake_shards

        # 1. Failure path: seed_cloud_room raises -> handle, backend, and _cloud_context untouched.
        with (
            patch.object(_core, "export_cloud_seed_document_set", side_effect=_fake_export, create=True),
            patch.object(cloud_mod, "seed_cloud_room", side_effect=RuntimeError("network down")),
        ):
            with pytest.raises(RuntimeError, match="network down"):
                font.save_to_cloud("TestFont", token="tok", attach=True, progress=False)

        assert export_calls == [(original_handle, False)]
        assert font._backend is original_backend
        assert font._handle == original_handle
        assert font._cloud_context is None

        # 2. Success path with attach=True: opens hydrated cloud doc set, swaps backend, closes old handle.
        new_handle = 999999
        closed_handles: list[int] = []
        fake_session = object()

        def _fake_open_cloud(docs, read_only):
            assert docs == fake_shards
            assert read_only is False
            return new_handle

        orig_close = original_backend.close

        def _track_close():
            closed_handles.append(original_handle)
            orig_close()

        with (
            patch.object(_core, "export_cloud_seed_document_set", side_effect=_fake_export, create=True),
            patch.object(_core, "open_cloud_document_set", side_effect=_fake_open_cloud),
            patch.object(cloud_mod, "seed_cloud_room", return_value=(fake_session, "asset-ok")),
            patch.object(original_backend, "close", side_effect=_track_close),
        ):
            asset_id = font.save_to_cloud("TestFont", token="tok", attach=True, progress=False)

        assert asset_id == "asset-ok"
        assert export_calls[-1] == (original_handle, False)
        assert closed_handles == [original_handle]
        assert font._handle == new_handle
        assert font._cloud_context is not None
        assert font._cloud_context["room_id"] == "asset-ok"
        assert font._cloud_context["session"] is fake_session
        # Prevent __del__/finally from calling _core.close_font on fake handle 999999
        font._backend._closed = True
    finally:
        font.close()


def test_ct6_layer_scoped_glyph_push_envelope_and_fallback() -> None:
    """CT-6: Single-layer glyph edits (including automatic composite cascade) emit
    layer-scoped changes without allGlyphsChanged; root/fallback edits keep allGlyphsChanged."""
    font_json = json.dumps(
        {
            "upm": 1000,
            "version": [1, 0],
            "date": "2026-01-01T00:00:00Z",
            "axes": [
                {
                    "name": {"dflt": "Weight"},
                    "tag": "wght",
                    "min": 400.0,
                    "default": 400.0,
                    "max": 700.0,
                }
            ],
            "masters": [
                {
                    "id": "M1",
                    "name": {"dflt": "Regular"},
                    "location": {"wght": 400.0},
                    "metrics": {"Ascender": 800, "Descender": -200},
                    "kerning": {},
                    "guides": [],
                },
                {
                    "id": "M2",
                    "name": {"dflt": "Bold"},
                    "location": {"wght": 700.0},
                    "metrics": {"Ascender": 800, "Descender": -200},
                    "kerning": {},
                    "guides": [],
                },
            ],
            "instances": [],
            "glyphs": [
                {
                    "name": "l",
                    "exported": True,
                    "category": "Base",
                    "codepoints": [108],
                    "layers": [
                        {
                            "id": "M1",
                            "width": 250,
                            "master": {"type": "DefaultForMaster", "master": "M1"},
                            "shapes": [
                                {
                                    "closed": True,
                                    "nodes": [
                                        {"x": 40, "y": 0, "nodetype": "Line", "smooth": False},
                                        {"x": 210, "y": 0, "nodetype": "Line", "smooth": False},
                                        {"x": 210, "y": 700, "nodetype": "Line", "smooth": False},
                                        {"x": 40, "y": 700, "nodetype": "Line", "smooth": False},
                                    ],
                                }
                            ],
                            "anchors": [],
                            "guides": [],
                        },
                        {
                            "id": "M2",
                            "width": 300,
                            "master": {"type": "DefaultForMaster", "master": "M2"},
                            "shapes": [
                                {
                                    "closed": True,
                                    "nodes": [
                                        {"x": 30, "y": 0, "nodetype": "Line", "smooth": False},
                                        {"x": 270, "y": 0, "nodetype": "Line", "smooth": False},
                                        {"x": 270, "y": 700, "nodetype": "Line", "smooth": False},
                                        {"x": 30, "y": 700, "nodetype": "Line", "smooth": False},
                                    ],
                                }
                            ],
                            "anchors": [],
                            "guides": [],
                        },
                    ],
                },
                {
                    "name": "idotless",
                    "exported": True,
                    "category": "Base",
                    "codepoints": [305],
                    "layers": [
                        {
                            "id": "M1",
                            "width": 250,
                            "master": {"type": "DefaultForMaster", "master": "M1"},
                            "shapes": [
                                {
                                    "reference": "l",
                                    "transform": {
                                        "translation": [0.0, 0.0],
                                        "rotation": 0.0,
                                        "scale": [1.0, 1.0],
                                        "skew": [0.0, 0.0],
                                        "t_center": [0.0, 0.0],
                                    },
                                    "format_specific": {
                                        "com.schriftgestalt.Glyphs.alignment": 1,
                                    },
                                }
                            ],
                            "anchors": [],
                            "guides": [],
                        },
                        {
                            "id": "M2",
                            "width": 300,
                            "master": {"type": "DefaultForMaster", "master": "M2"},
                            "shapes": [
                                {
                                    "reference": "l",
                                    "transform": {
                                        "translation": [0.0, 0.0],
                                        "rotation": 0.0,
                                        "scale": [1.0, 1.0],
                                        "skew": [0.0, 0.0],
                                        "t_center": [0.0, 0.0],
                                    },
                                    "format_specific": {
                                        "com.schriftgestalt.Glyphs.alignment": 1,
                                    },
                                }
                            ],
                            "anchors": [],
                            "guides": [],
                        },
                    ],
                },
            ],
            "features": {"classes": {}, "prefixes": {}, "features": []},
            "names": {"family_name": {"dflt": "CT6Cascade"}},
        }
    )

    seed_font = cp.Font.from_json_string(font_json)
    try:
        seed_shards = [
            (sid, bytes(raw))
            for sid, raw in _core.export_cloud_seed_document_set(seed_font._handle, False)
        ]
    finally:
        seed_font.close()

    font = cp.Font.from_cloud_snapshot(seed_shards)
    try:
        session = CloudSession(
            asset_id="asset-ct6",
            api_token="api-tok",
            api_url="https://counterpunch.space",
            read_only=False,
            room_token="room-tok",
            room_url="https://rooms.counterpunch.space/r/asset-ct6",
            room_token_acquired_at=time.monotonic(),
        )
        font._cloud_context = {"session": session, "read_only": False}

        posted: list[tuple[str, dict[str, Any]]] = []

        class FakeResp:
            headers: dict[str, str] = {}

            def __init__(self, body: bytes = b'{"ok": true}') -> None:
                self._body = body

            def read(self) -> bytes:
                return self._body

            def __enter__(self) -> FakeResp:
                return self

            def __exit__(self, *args: Any) -> None:
                pass

        def fake_urlopen(req: Any, **kwargs: Any) -> FakeResp:
            if req.full_url.endswith("/live") and req.get_method() == "POST":
                body = json.loads(req.data.decode("utf-8"))
                posted.append((req.full_url, body))
                return FakeResp(b'{"ok": true}')
            return FakeResp(_encode_cpk1({}))

        # 1. Edit l/M1 width -> cascades to idotless/M1 only (M2 untouched on both)
        font.glyphs["l"].drawings[0].width = 285
        with (
            patch("urllib.request.urlopen", side_effect=fake_urlopen),
            patch.object(session, "fetch_shard_updates", return_value=[]),
        ):
            font.push()

        glyph_envelopes: dict[str, dict[str, Any]] = {}
        for _url, body in posted:
            env = body["collaborationMessages"][0]
            names = env["metadata"]["changedGlyphNames"]
            if names:
                glyph_envelopes[names[0]] = env

        assert set(glyph_envelopes.keys()) == {"l", "idotless"}
        for gname in ("l", "idotless"):
            env = glyph_envelopes[gname]
            assert env["changes"] == [{"path": f"glyphs.{gname}:layers.M1", "op": "set"}]
            assert env["metadata"]["changedGlyphNames"] == [gname]
            assert env["metadata"]["changedLayerIds"] == ["M1"]
            assert env["metadata"]["undoScope"] == "layer"
            assert "allGlyphsChanged" not in env["metadata"]

        # 2. Edit both M1 and M2 on l -> both layers reported, undoScope == "glyph", no allGlyphsChanged
        posted.clear()
        font.glyphs["l"].drawings[0].width = 295
        font.glyphs["l"].drawings[1].width = 345
        with (
            patch("urllib.request.urlopen", side_effect=fake_urlopen),
            patch.object(session, "fetch_shard_updates", return_value=[]),
        ):
            font.push()

        l_env = next(
            body["collaborationMessages"][0]
            for _url, body in posted
            if body["collaborationMessages"][0]["metadata"]["changedGlyphNames"] == ["l"]
        )
        assert l_env["changes"] == [
            {"path": "glyphs.l:layers.M1", "op": "set"},
            {"path": "glyphs.l:layers.M2", "op": "set"},
        ]
        assert l_env["metadata"]["changedLayerIds"] == ["M1", "M2"]
        assert l_env["metadata"]["undoScope"] == "glyph"
        assert "allGlyphsChanged" not in l_env["metadata"]

        # 3. Edit glyph root field (codepoints) -> root_changed=True -> keeps allGlyphsChanged=True
        posted.clear()
        font.glyphs["idotless"].codepoints.append(0xE001)
        with (
            patch("urllib.request.urlopen", side_effect=fake_urlopen),
            patch.object(session, "fetch_shard_updates", return_value=[]),
        ):
            font.push()

        glyph_posts = [
            body["collaborationMessages"][0]
            for url, body in posted
            if "/shards/glyph/" in url
        ]
        assert len(glyph_posts) == 1
        assert glyph_posts[0]["changes"] == []
        assert glyph_posts[0]["metadata"]["allGlyphsChanged"] is True
        assert glyph_posts[0]["metadata"]["undoScope"] == "glyph"

        # 4. Direct push_shard_update without glyph_meta falls back to allGlyphsChanged=True
        posted.clear()
        with patch("urllib.request.urlopen", side_effect=fake_urlopen):
            session.push_shard_update("glyph:g-fallback", b"\x00")
        assert len(posted) == 1
        fb_env = posted[0][1]["collaborationMessages"][0]
        assert fb_env["changes"] == []
        assert fb_env["metadata"]["allGlyphsChanged"] is True
        assert fb_env["metadata"]["undoScope"] == "glyph"
    finally:
        font.close()


def test_ct_c1_hydrate_all_shards_coalesces_initial_structural_pack() -> None:
    """CT-C1: hydrate_all_shards prefetches :0 structural shards in one /pack and only fetches extra buckets."""
    session = CloudSession(
        asset_id="asset-ct-c1",
        api_token="pat-secret",
        api_url="https://example.test",
        read_only=False,
        room_token="tok",
        room_url="https://rooms.example.test/rooms/asset-ct-c1",
    )

    # Case 1: only :0 structural buckets -> no second structural fetch_shard_updates call.
    calls: list[list[str]] = []

    def fake_fetch(shard_ids: list[str], **_kw):
        calls.append(list(shard_ids))
        return [(sid, f"bytes:{sid}".encode()) for sid in shard_ids]

    with (
        patch.object(session, "acquire_room_token"),
        patch.object(session, "fetch_shard_updates", side_effect=fake_fetch),
        patch(
            "counterpunch.cloud._core.discover_cloud_core_shards",
            return_value=json.dumps(
                {
                    "layout_shard_ids": ["features", "font-deps", "catalog:0", "kerning:0"],
                    "glyph_shard_ids": ["glyph:g1"],
                }
            ),
        ),
        patch(
            "counterpunch.cloud._core.discover_cloud_catalog_glyphs",
            return_value=["glyph:g2"],
        ),
    ):
        updates = session.hydrate_all_shards()

    assert calls == [
        ["font-core", "features", "font-deps", "catalog:0", "kerning:0"],
        ["glyph:g1", "glyph:g2"],
    ]
    assert [sid for sid, _ in updates] == [
        "font-core",
        "features",
        "font-deps",
        "catalog:0",
        "kerning:0",
        "glyph:g1",
        "glyph:g2",
    ]

    # CT-39: a room without a font-deps shard is told apart from one that was not asked.
    def fetch_without_deps(shard_ids: list[str], **_kw):
        return [(sid, b"x") for sid in shard_ids if sid != "font-deps"]

    with (
        patch.object(session, "acquire_room_token"),
        patch.object(session, "fetch_shard_updates", side_effect=fetch_without_deps),
        patch(
            "counterpunch.cloud._core.discover_cloud_core_shards",
            return_value=json.dumps({"layout_shard_ids": [], "glyph_shard_ids": []}),
        ),
    ):
        assert session.hydrate_all_shards() == [("font-core", b"x"), ("font-deps", b"")]

    # Case 2: additional buckets beyond :0 -> follow-up structural call fetches only the extras.
    calls.clear()
    with (
        patch.object(session, "acquire_room_token"),
        patch.object(session, "fetch_shard_updates", side_effect=fake_fetch),
        patch(
            "counterpunch.cloud._core.discover_cloud_core_shards",
            return_value=json.dumps(
                {
                    "layout_shard_ids": [
                        "features",
                        "font-deps",
                        "catalog:0",
                        "catalog:1",
                        "kerning:0",
                        "kerning:1",
                    ],
                    "glyph_shard_ids": [],
                }
            ),
        ),
        patch(
            "counterpunch.cloud._core.discover_cloud_catalog_glyphs",
            return_value=["glyph:g3"],
        ),
    ):
        updates2 = session.hydrate_all_shards()

    assert calls == [
        ["font-core", "features", "font-deps", "catalog:0", "kerning:0"],
        ["catalog:1", "kerning:1"],
        ["glyph:g3"],
    ]
    assert [sid for sid, _ in updates2] == [
        "font-core",
        "features",
        "font-deps",
        "catalog:0",
        "kerning:0",
        "catalog:1",
        "kerning:1",
        "glyph:g3",
    ]


def test_ct40_push_follows_a_room_that_moved_to_layout2() -> None:
    """A push first looks where the room keeps its kerning now, and writes there."""
    font = cp.Font.from_cloud_snapshot(_load_v0_4_4_docs())
    with cp.Font.from_json_string(font.toJSONString()) as copy:
        moved = dict(_core.export_cloud_seed_document_set(copy._handle, False))
    fetched: list[list[str]] = []
    pushed: list[str] = []

    class MovedRoom:
        def fetch_shard_updates(self, shard_ids: list[str]) -> list[tuple[str, bytes]]:
            fetched.append(list(shard_ids))
            # This room has no features shard.
            return [(sid, moved[sid]) for sid in shard_ids if sid in moved and sid != "features"]

        def push_shard_update(self, shard_id: str, update_bytes: bytes) -> dict[str, object]:
            pushed.append(shard_id)
            return {"ok": True}

    try:
        font._cloud_context = {"session": MovedRoom(), "read_only": False}
        assert font.push() == {"pushed_shards": []}
        assert fetched == []  # Nothing to send, nothing to ask.

        station = font.stations[0]
        station.kerning["A:B"] = -77
        font.push()
        assert fetched[0] == ["font-core"]
        assert fetched[1] == ["features", "catalog:0", "kerning:0"]
        assert "kerning:0" in pushed
        assert font.stations[0].kerning["A:B"] == -77
    finally:
        font.close()
