"""Official Counterpunch Cloud HTTP client for hydration (`pack`) and live write-back (`shards/:path/live`).

Uses Python's standard library (`urllib.request`, `ssl`, `struct`, `uuid`) so the
wheel carries zero third-party runtime dependencies. Authenticates against the
Counterpunch website with a Personal API Token (`COUNTERPUNCH_TOKEN` or `token=`),
exchanges it for a signed collab room token via `POST /api/cloud/assets/:id/room-token`,
hydrates sharded `yrs` rooms via `POST /room/:id/pack` (`CPK1` binary shard-pack),
and pushes incremental `yrs` updates via `POST /room/:id/shards/:path/live`.
"""

from __future__ import annotations

import base64
import concurrent.futures
from dataclasses import dataclass, field
import hashlib
import json
import os
import ssl
import struct
import threading
import time
from typing import Any
import urllib.error
import urllib.parse
import urllib.request
import uuid

from counterpunch import _core

DEFAULT_API_URL = "https://counterpunch.space"
TOKEN_ENV_VAR = "COUNTERPUNCH_TOKEN"
INSECURE_TLS_ENV_VAR = "COUNTERPUNCH_INSECURE_TLS"

PACK_MAGIC = b"CPK1"
PACK_FRAME_SHARD = 1
PACK_FRAME_RECEIPT = 2
PACK_FRAME_ERROR = 3
PACK_FRAME_END = 4
PACK_FRAME_DEFERRED = 5
PACK_DIGEST_BYTES = 32
PACK_BATCH_SIZE = 256
ROOM_TOKEN_REFRESH_AGE_SECONDS = 12 * 60.0
TRANSIENT_HTTP_STATUS_CODES = (429, 500, 502, 503, 504)
TRANSIENT_RETRY_DELAYS = (0.15, 0.35, 0.75, 1.5)
_MAX_PART_BYTES = 1048576 - 1024
_TARGET_PART_BYTES = 1048576 // 2


def decode_collab_live_frames(data: bytes) -> list[bytes]:
    """Decode binary framed response from `GET /room/:id/shards/:path/live` via Rust core."""
    return [bytes(b) for b in _core.decode_collab_live_frames_py(bytes(data))]


def resolve_api_token(token: str | None = None) -> str:
    resolved = (token or os.environ.get(TOKEN_ENV_VAR) or "").strip()
    if not resolved:
        raise PermissionError(
            f"Missing Counterpunch API token. Pass token=... or set {TOKEN_ENV_VAR}."
        )
    return resolved


def _make_ssl_context(url: str) -> ssl.SSLContext | None:
    if not url.lower().startswith("https://"):
        return None
    if os.environ.get(INSECURE_TLS_ENV_VAR) in ("1", "true", "TRUE", "yes"):
        ctx = ssl.create_default_context()
        ctx.check_hostname = False
        ctx.verify_mode = ssl.CERT_NONE
        return ctx
    return ssl.create_default_context()


def parse_cpk1_pack_with_receipts(
    data: bytes,
) -> tuple[dict[str, bytes], dict[str, int], list[str]]:
    """Parse a Counterpunch `CPK1` binary shard-pack response via Rust core."""
    shards, receipts, deferred = _core.parse_cpk1_pack_with_receipts_py(bytes(data))
    return (
        {str(k): bytes(v) for k, v in shards.items()},
        {str(k): int(v) for k, v in receipts.items()},
        [str(s) for s in deferred],
    )


@dataclass
class CloudSession:
    asset_id: str
    api_token: str
    api_url: str
    read_only: bool
    room_token: str = ""
    room_url: str = ""
    role: str = ""
    client_id: str = field(default_factory=lambda: f"cp-py-{uuid.uuid4().hex[:12]}")
    seq: int = 0
    room_token_acquired_at: float = 0.0
    _token_lock: threading.Lock = field(
        default_factory=threading.Lock, init=False, repr=False, compare=False
    )
    _inflight_push_seq: dict[tuple[str, int, int], tuple[int, str, str]] = field(
        default_factory=dict, init=False, repr=False, compare=False
    )
    _inflight_multipart: dict[tuple[str, int], tuple[str, tuple[str, ...], int]] = field(
        default_factory=dict, init=False, repr=False, compare=False
    )

    def _ensure_fresh_room_token(self) -> None:
        with self._token_lock:
            old_token = self.room_token
            needs_refresh = (
                not self.room_token
                or not self.room_url
                or (time.monotonic() - self.room_token_acquired_at) > ROOM_TOKEN_REFRESH_AGE_SECONDS
            )
        if needs_refresh:
            self.acquire_room_token(expected_old_token=old_token)

    def _request_with_retry(
        self,
        make_request: Any,
        *,
        allow_token_refresh: bool,
        ignore_statuses: tuple[int, ...] = (),
        error_label: str,
        auth_error_label: str,
    ) -> tuple[bytes, dict[str, str]] | None:
        """Execute an HTTP request with bounded retry on transient 5xx/429/network
        errors (CT-18) and one reactive room-token refresh on 401/403 (CT-5).
        """
        refreshed_token = False
        transient_attempt = 0
        while True:
            used_token = self.room_token
            req = make_request()
            try:
                with urllib.request.urlopen(
                    req, timeout=60, context=_make_ssl_context(req.full_url)
                ) as resp:
                    raw = resp.read()
                    headers = (
                        {k.lower(): v for k, v in resp.headers.items()}
                        if getattr(resp, "headers", None) is not None
                        else {}
                    )
                    return raw, headers
            except urllib.error.HTTPError as exc:
                err_body = exc.read().decode("utf-8", errors="replace")
                if exc.code in ignore_statuses:
                    return None
                if exc.code in (401, 403):
                    if allow_token_refresh and not refreshed_token:
                        refreshed_token = True
                        self.acquire_room_token(expected_old_token=used_token)
                        continue
                    raise PermissionError(
                        f"{auth_error_label} ({exc.code}): {err_body}"
                    ) from exc
                payload: Any = None
                if exc.code in (409, 500, 503):
                    try:
                        payload = json.loads(err_body) if err_body.strip() else None
                    except ValueError:
                        payload = None
                is_retryable_status = False
                if exc.code == 409:
                    is_retryable_status = isinstance(payload, dict) and (
                        payload.get("retryable") is True
                        or payload.get("code") == "tail_full"
                    )
                elif exc.code in TRANSIENT_HTTP_STATUS_CODES:
                    is_permanent_500 = isinstance(payload, dict) and (
                        payload.get("retryable") is False
                        or payload.get("code") == "broken_journal"
                    )
                    is_retryable_status = not is_permanent_500
                if (
                    is_retryable_status
                    and transient_attempt < len(TRANSIENT_RETRY_DELAYS)
                ):
                    delay = TRANSIENT_RETRY_DELAYS[transient_attempt]
                    retry_after = (
                        exc.headers.get("Retry-After")
                        if getattr(exc, "headers", None) is not None
                        else None
                    )
                    if retry_after:
                        try:
                            delay = min(5.0, max(0.05, float(retry_after)))
                        except ValueError:
                            pass
                    transient_attempt += 1
                    time.sleep(delay)
                    continue
                raise RuntimeError(
                    f"{error_label} ({exc.code}): {err_body}"
                ) from exc
            except (urllib.error.URLError, TimeoutError, ConnectionError, OSError) as exc:
                if transient_attempt < len(TRANSIENT_RETRY_DELAYS):
                    delay = TRANSIENT_RETRY_DELAYS[transient_attempt]
                    transient_attempt += 1
                    time.sleep(delay)
                    continue
                raise RuntimeError(f"{error_label} (network error): {exc}") from exc

    def _build_request(
        self,
        url: str,
        *,
        method: str,
        accept: str,
        token: str,
        body: bytes | None = None,
    ) -> urllib.request.Request:
        headers = {
            "Authorization": f"Bearer {token}",
            "Accept": accept,
            "User-Agent": "counterpunch-py/0.1.0",
        }
        if body is not None:
            headers["Content-Type"] = "application/json"
        return urllib.request.Request(url, data=body, headers=headers, method=method)

    def acquire_room_token(self, *, expected_old_token: str | None = None) -> None:
        with self._token_lock:
            if expected_old_token is not None and self.room_token != expected_old_token:
                return
            base = self.api_url.rstrip("/")
            url = f"{base}/api/cloud/assets/{self.asset_id}/room-token"
            body = json.dumps({"roomLayout": 2, "readOnly": self.read_only}).encode("utf-8")

            def _make_req() -> urllib.request.Request:
                return self._build_request(
                    url,
                    method="POST",
                    accept="application/json",
                    token=self.api_token,
                    body=body,
                )

            res = self._request_with_retry(
                _make_req,
                allow_token_refresh=False,
                error_label="Counterpunch room-token request failed",
                auth_error_label="Counterpunch cloud auth failed",
            )
            assert res is not None
            raw, _headers = res
            payload = json.loads(raw.decode("utf-8"))

            token = payload.get("token")
            room_url = payload.get("roomUrl")
            if not token or not room_url:
                raise RuntimeError(f"Invalid room-token response: {payload}")
            self.room_token = str(token)
            self.room_url = str(room_url).rstrip("/")
            self.role = str(payload.get("role", ""))
            self.room_token_acquired_at = time.monotonic()

    def _fetch_pack_with_receipts(
        self, shard_ids: list[str]
    ) -> tuple[dict[str, bytes], dict[str, int]]:
        if not shard_ids:
            return {}, {}
        self._ensure_fresh_room_token()

        pending = list(dict.fromkeys(shard_ids))
        collected: dict[str, bytes] = {}
        receipts: dict[str, int] = {}

        while pending:
            batch = pending[:PACK_BATCH_SIZE]
            pending = pending[PACK_BATCH_SIZE:]
            body = json.dumps({"ids": batch}).encode("utf-8")

            def _make_req(payload_bytes: bytes = body) -> urllib.request.Request:
                return self._build_request(
                    f"{self.room_url}/pack",
                    method="POST",
                    accept="application/vnd.counterpunch.shard-pack",
                    token=self.room_token,
                    body=payload_bytes,
                )

            res = self._request_with_retry(
                _make_req,
                allow_token_refresh=True,
                error_label="Counterpunch collab pack request failed",
                auth_error_label="Counterpunch collab pack auth failed",
            )
            assert res is not None
            raw, _headers = res
            got, got_receipts, deferred = parse_cpk1_pack_with_receipts(raw)
            collected.update(got)
            receipts.update(got_receipts)
            if deferred:
                pending = deferred + pending

        return collected, receipts

    def fetch_pack_shards(self, shard_ids: list[str]) -> dict[str, bytes]:
        collected, _receipts = self._fetch_pack_with_receipts(shard_ids)
        return collected

    def fetch_live_tail(self, shard_id: str, after_log_id: int = 0) -> list[bytes]:
        """Fetch uncompacted live Durable Object updates for `shard_id` after `after_log_id`."""
        self._ensure_fresh_room_token()
        shard_path = shard_id.replace(":", "/")

        def _make_req() -> urllib.request.Request:
            return self._build_request(
                f"{self.room_url}/shards/{shard_path}/live"
                f"?afterLogId={int(after_log_id)}&rebaseline=state",
                method="GET",
                accept="application/octet-stream, application/json",
                token=self.room_token,
            )

        res = self._request_with_retry(
            _make_req,
            allow_token_refresh=True,
            ignore_statuses=(404, 501),
            error_label=f"Counterpunch collab live-tail request failed for {shard_id!r}",
            auth_error_label="Counterpunch collab live-tail auth failed",
        )
        if res is None:
            return []
        raw, headers = res
        catch_up = (headers.get("x-catch-up") or "").lower()
        content_type = (headers.get("content-type") or "").lower()
        if catch_up == "state":
            return [raw] if raw else []
        if "application/octet-stream" in content_type:
            return decode_collab_live_frames(raw)
        if raw:
            payload = json.loads(raw.decode("utf-8"))
            b64 = payload.get("update")
            if isinstance(b64, str) and b64:
                return [base64.b64decode(b64)]
        return []

    def fetch_shard_updates(self, shard_ids: list[str]) -> list[tuple[str, bytes]]:
        """Fetch compacted checkpoints via `/pack` plus uncompacted DO live tails."""
        if not shard_ids:
            return []
        requested = list(dict.fromkeys(shard_ids))
        checkpoints, receipts = self._fetch_pack_with_receipts(requested)

        # CT-17 / CT-23: Always fetch the uncompacted DO live tail after
        # `throughLogId` for every shard (including `glyph:*`), using bounded
        # parallel workers when fetching multiple shards while preserving
        # deterministic `requested` order.
        tails_by_sid: dict[str, list[bytes]] = {}
        if len(requested) > 1:
            max_workers = min(8, len(requested))
            with concurrent.futures.ThreadPoolExecutor(max_workers=max_workers) as pool:
                futures = {
                    sid: pool.submit(self.fetch_live_tail, sid, receipts.get(sid, 0))
                    for sid in requested
                }
                for sid in requested:
                    tails_by_sid[sid] = futures[sid].result()
        elif len(requested) == 1:
            sid = requested[0]
            tails_by_sid[sid] = self.fetch_live_tail(sid, receipts.get(sid, 0))

        updates: list[tuple[str, bytes]] = []
        for sid in requested:
            ckpt = checkpoints.get(sid)
            if ckpt:
                updates.append((sid, ckpt))
            for tail_bytes in tails_by_sid.get(sid, ()):
                if tail_bytes:
                    updates.append((sid, tail_bytes))
        return updates

    def hydrate_all_shards(self) -> list[tuple[str, bytes]]:
        """Hydrate `font-core`, any Room Layout 2 shards, and all `glyph:<uuid>` shards."""
        self.acquire_room_token()
        all_updates: list[tuple[str, bytes]] = []
        core_updates = self.fetch_shard_updates(["font-core"])
        if not core_updates:
            raise RuntimeError(f"Cloud room '{self.asset_id}' has no 'font-core' shard")
        all_updates.extend(core_updates)

        core_raws = [raw for sid, raw in core_updates if sid == "font-core" and raw]
        discovered = json.loads(_core.discover_cloud_core_shards(core_raws)) if core_raws else {}
        layout_ids: list[str] = list(dict.fromkeys(discovered.get("layout_shard_ids", [])))
        glyph_ids: list[str] = list(dict.fromkeys(discovered.get("glyph_shard_ids", [])))

        if layout_ids:
            layout_updates = self.fetch_shard_updates(layout_ids)
            all_updates.extend(layout_updates)
            catalog_docs = [
                (sid, raw) for sid, raw in layout_updates if sid.startswith("catalog:")
            ]
            if catalog_docs:
                cat_glyphs = _core.discover_cloud_catalog_glyphs(catalog_docs)
                glyph_ids = list(dict.fromkeys(glyph_ids + cat_glyphs))

        if glyph_ids:
            glyph_updates = self.fetch_shard_updates(glyph_ids)
            all_updates.extend(glyph_updates)

        return all_updates

    def push_shard_update(self, shard_id: str, update_bytes: bytes) -> dict[str, object]:
        """Push one incremental Yjs v1 update to `POST /room/:id/shards/:path/live`.

        Oversized updates (> MAX_YJS_PACKET_BYTES - 1024) are automatically split
        using canonical Rust `counterpunch_core::update_split::split_yjs_update_v1`
        so the Durable Object validator/compactor memory cap is never exceeded.
        """
        max_part_bytes = _MAX_PART_BYTES
        target_part_bytes = _TARGET_PART_BYTES
        if len(update_bytes) > max_part_bytes:
            parts = _core.split_yjs_update(update_bytes, target_part_bytes, max_part_bytes)
            if not parts:
                raise RuntimeError(
                    f"Update for shard '{shard_id}' ({len(update_bytes)} bytes) exceeds "
                    f"the cloud packet limit ({max_part_bytes} bytes) and cannot be split."
                )
            part_total = len(parts)
            part_bytes = [bytes(part) for part in parts]
            part_hashes = tuple(hashlib.sha256(p).hexdigest() for p in part_bytes)
            mp_key = (shard_id, part_total)
            mp_cached = self._inflight_multipart.get(mp_key)
            if mp_cached is not None and mp_cached[1] == part_hashes:
                base_txn_id, _cached_hashes, start_index = mp_cached
            else:
                # CT-27: Purge any stale multipart/per-part state for this shard before starting a new batch.
                for key in [k for k in self._inflight_multipart if k[0] == shard_id]:
                    self._inflight_multipart.pop(key, None)
                for key in [k for k in self._inflight_push_seq if k[0] == shard_id]:
                    self._inflight_push_seq.pop(key, None)
                base_txn_id = f"{self.client_id}:{self.seq + 1}:{uuid.uuid4().hex[:8]}"
                start_index = 0
                self._inflight_multipart[mp_key] = (base_txn_id, part_hashes, 0)
            last_res: dict[str, object] = {"ok": True}
            for part_index in range(start_index, part_total):
                last_res = self._push_single_shard_update(
                    shard_id,
                    part_bytes[part_index],
                    part_index=part_index,
                    part_total=part_total,
                    base_txn_id=base_txn_id,
                )
                self._inflight_multipart[mp_key] = (base_txn_id, part_hashes, part_index + 1)
            self._inflight_multipart.pop(mp_key, None)
            return last_res
        # CT-27: Single-part push purges any stale multipart state for this shard.
        for key in [k for k in self._inflight_multipart if k[0] == shard_id]:
            self._inflight_multipart.pop(key, None)
        for key in [k for k in self._inflight_push_seq if k[0] == shard_id and k[2] > 1]:
            self._inflight_push_seq.pop(key, None)
        return self._push_single_shard_update(shard_id, update_bytes)

    def _push_single_shard_update(
        self,
        shard_id: str,
        update_bytes: bytes,
        *,
        part_index: int = 0,
        part_total: int = 1,
        base_txn_id: str | None = None,
    ) -> dict[str, object]:
        """Push one sized Yjs v1 update to `POST /room/:id/shards/:path/live`."""
        self._ensure_fresh_room_token()

        inflight_key = (shard_id, part_index, part_total)
        update_sha256 = hashlib.sha256(update_bytes).hexdigest()
        cached = self._inflight_push_seq.get(inflight_key)
        if cached is not None and (base_txn_id is None or cached[1] == base_txn_id):
            assigned_seq, cached_txn_id, cached_sha256 = cached
            if cached_sha256 == update_sha256:
                root_txn_id = cached_txn_id
            else:
                root_txn_id = base_txn_id or f"{self.client_id}:{assigned_seq}:{uuid.uuid4().hex[:8]}"
                self._inflight_push_seq[inflight_key] = (assigned_seq, root_txn_id, update_sha256)
        else:
            self.seq += 1
            assigned_seq = self.seq
            root_txn_id = base_txn_id or f"{self.client_id}:{assigned_seq}:{uuid.uuid4().hex[:8]}"
            self._inflight_push_seq[inflight_key] = (assigned_seq, root_txn_id, update_sha256)
        shard_path = shard_id.replace(":", "/")
        is_leading_part = part_total > 1 and part_index < part_total - 1
        txn_id = (
            f"{root_txn_id}#part-{part_index + 1}/{part_total}"
            if is_leading_part
            else root_txn_id
        )
        is_glyph_shard = shard_id.startswith("glyph:")
        changes: list[dict[str, object]] = []
        if not is_glyph_shard:
            if shard_id == "features":
                changes.append({"path": "features", "op": "set"})
            elif shard_id.startswith("kerning:"):
                changes.append({"path": "masters", "op": "set"})
            elif shard_id.startswith("catalog:"):
                changes.append({"path": "glyphCatalog", "op": "set"})
                changes.append({"path": "glyphOrder", "op": "set"})
            else:
                for key in (
                    "masters",
                    "names",
                    "axes",
                    "instances",
                    "glyphOrder",
                    "glyphCatalog",
                    "first_kern_groups",
                    "second_kern_groups",
                    "upm",
                    "version",
                    "features",
                    "format_specific",
                ):
                    changes.append({"path": key, "op": "set"})
        metadata: dict[str, object] = {
            "editType": "outline" if is_glyph_shard else "font",
            "editSource": "counterpunch-py",
            "compileChangeSource": "remote",
            "changedGlyphNames": [],
            "changedLayerIds": [],
            "workerReplayTargets": [],
            "historyItemId": root_txn_id,
            "historyAction": "edit",
            "undoScope": "glyph" if is_glyph_shard else "font",
        }
        if is_glyph_shard:
            metadata["allGlyphsChanged"] = True
        envelope: dict[str, object] = {
            "schemaVersion": 1,
            "transactionId": txn_id,
            "localSequence": assigned_seq,
            "roomSequence": None,
            "baseRevision": None,
            "changes": changes,
            "metadata": metadata,
            "source": "counterpunch-py",
            "label": "Python edit",
            "summary": f"counterpunch-py update ({shard_id})",
            "windowId": self.client_id,
            "timestamp": int(time.time() * 1000),
        }
        if is_leading_part:
            envelope["part"] = {
                "index": part_index,
                "total": part_total,
                "of": root_txn_id,
            }
        elif is_glyph_shard:
            envelope["glyphRevision"] = root_txn_id

        body = json.dumps(
            {
                "clientId": self.client_id,
                "seq": assigned_seq,
                "clientTransactionId": txn_id,
                "collaborationMessages": [envelope],
                "update": base64.b64encode(update_bytes).decode("ascii"),
            }
        ).encode("utf-8")

        def _make_req() -> urllib.request.Request:
            return self._build_request(
                f"{self.room_url}/shards/{shard_path}/live",
                method="POST",
                accept="application/json",
                token=self.room_token,
                body=body,
            )

        res = self._request_with_retry(
            _make_req,
            allow_token_refresh=True,
            error_label=f"Counterpunch collab push failed on shard '{shard_id}'",
            auth_error_label=f"Counterpunch collab push denied on shard '{shard_id}'",
        )
        assert res is not None
        self._inflight_push_seq.pop(inflight_key, None)
        raw_bytes, _headers = res
        raw = raw_bytes.decode("utf-8", errors="replace")
        return json.loads(raw) if raw.strip() else {"ok": True}


def fetch_cloud_room_documents(
    room_id: str,
    *,
    token: str,
    api_url: str | None = None,
    read_only: bool = False,
) -> tuple[CloudSession, list[tuple[str, bytes]]]:
    """Create a `CloudSession` and hydrate all shards for `room_id`."""
    base = (api_url or os.environ.get("COUNTERPUNCH_API_URL") or DEFAULT_API_URL).rstrip("/")
    session = CloudSession(
        asset_id=room_id,
        api_token=token,
        api_url=base,
        read_only=read_only,
    )
    docs = session.hydrate_all_shards()
    return session, docs
