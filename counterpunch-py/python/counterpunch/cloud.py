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
import math
import os
import ssl
import struct
import sys
import threading
import time
from typing import Any, Callable
import urllib.error
import urllib.parse
import urllib.request
import uuid

from counterpunch import _core

DEFAULT_API_URL = "https://counterpunch.space"
TOKEN_ENV_VAR = "COUNTERPUNCH_TOKEN"
INSECURE_TLS_ENV_VAR = "COUNTERPUNCH_INSECURE_TLS"

PACK_MAGIC = b"CPK1"
PACK_CONTENT_TYPE = "application/vnd.counterpunch.shard-pack"
PACK_FRAME_SHARD = 1
PACK_FRAME_RECEIPT = 2
PACK_FRAME_ERROR = 3
PACK_FRAME_END = 4
PACK_FRAME_DEFERRED = 5
PACK_DIGEST_BYTES = 32
PACK_OVERHEAD_BYTES = len(PACK_MAGIC) + 8 + PACK_DIGEST_BYTES  # 44-byte header + end frame
PACK_FRAME_OVERHEAD_BYTES = 8 + PACK_DIGEST_BYTES  # 40-byte frame header + SHA-256 digest
PACK_BATCH_SIZE = 256
PACK_CONCURRENCY = 6
SEED_PACK_MAX_SHARDS = 8000
SEED_PACK_MAX_BYTES = 8 * 1024 * 1024
LARGE_SHARD_BYTES = 1024 * 1024
ROOM_TOKEN_REFRESH_AGE_SECONDS = 12 * 60.0
TRANSIENT_HTTP_STATUS_CODES = (429, 500, 502, 503, 504)
TRANSIENT_RETRY_DELAYS = (0.15, 0.35, 0.75, 1.5)
_MAX_PART_BYTES = 1048576 - 1024
_TARGET_PART_BYTES = 1048576 // 2

ProgressCallback = Callable[[str, int, int], None]


class CloudProgressReporter:
    """Thread-safe terminal progress bar (to stderr) or custom progress callback."""

    def __init__(
        self,
        label: str,
        progress: bool | ProgressCallback | None = True,
        *,
        stream: Any = None,
    ) -> None:
        self._label = label
        self._stream = stream if stream is not None else sys.stderr
        self._callback: ProgressCallback | None = progress if callable(progress) else None
        self._enabled = bool(progress) if not callable(progress) else False
        self._lock = threading.Lock()
        self._started_at = time.monotonic()
        self._last_render_at = 0.0
        self._last_phase = ""
        self._last_bucket = -1
        self._finished = False

    def _is_tty(self) -> bool:
        fn = getattr(self._stream, "isatty", None)
        return bool(fn()) if callable(fn) else False

    def update(self, phase: str, completed: int, total: int) -> None:
        if self._callback is not None:
            self._callback(phase, completed, total)
            return
        if not self._enabled:
            return
        with self._lock:
            now = time.monotonic()
            elapsed = now - self._started_at
            is_tty = self._is_tty()
            pct = int(round((completed * 100.0) / total)) if total > 0 else 0
            pct = max(0, min(100, pct))
            phase_changed = phase != self._last_phase
            if is_tty:
                if (
                    not phase_changed
                    and completed < total
                    and (now - self._last_render_at) < 0.05
                ):
                    return
                bar_width = 24
                filled = int(round((pct / 100.0) * bar_width))
                bar = "█" * filled + "░" * (bar_width - filled)
                count_str = f" ({completed}/{total})" if total > 0 else ""
                line = f"\r{self._label} [{bar}] {pct:3d}%{count_str} {phase} ({elapsed:.1f}s)"
                self._stream.write(line.ljust(88))
                self._stream.flush()
                self._last_render_at = now
                self._last_phase = phase
            else:
                bucket = pct // 25 if total > 0 else -1
                if not phase_changed and bucket == self._last_bucket and completed < total:
                    return
                bar_width = 20
                filled = int(round((pct / 100.0) * bar_width))
                bar = "█" * filled + "░" * (bar_width - filled)
                count_str = f" ({completed}/{total})" if total > 0 else ""
                self._stream.write(
                    f"{self._label} [{bar}] {pct:3d}%{count_str} {phase} ({elapsed:.1f}s)\n"
                )
                self._stream.flush()
                self._last_render_at = now
                self._last_phase = phase
                self._last_bucket = bucket

    def finish(self, summary: str = "Done", total: int = 0) -> None:
        if self._finished:
            return
        self._finished = True
        if self._callback is not None:
            self._callback(summary, total, total)
            return
        if not self._enabled:
            return
        with self._lock:
            elapsed = time.monotonic() - self._started_at
            is_tty = self._is_tty()
            bar_width = 24 if is_tty else 20
            bar = "█" * bar_width
            count_str = f" ({total}/{total})" if total > 0 else ""
            prefix = "\r" if is_tty else ""
            line = f"{prefix}{self._label} [{bar}] 100%{count_str} {summary} ({elapsed:.2f}s)"
            self._stream.write((line.ljust(88) if is_tty else line) + "\n")
            self._stream.flush()


def encode_cpk1_seed_pack(shards: list[tuple[str, bytes]]) -> bytes:
    """Encode a list of `(shard_id, bytes)` into a `CPK1` seed pack via Rust core."""
    return bytes(_core.encode_cpk1_seed_pack_py([(str(sid), bytes(b)) for sid, b in shards]))


def parse_cpk1_seed_response(
    data: bytes,
) -> tuple[dict[str, dict[str, Any]], list[str]]:
    """Parse a `CPK1` response stream from `POST /room/:id/pack` via Rust core."""
    receipts_json, deferred = _core.parse_cpk1_seed_response_py(bytes(data))
    receipts = {
        str(sid): (json.loads(raw) if raw else {})
        for sid, raw in receipts_json.items()
    }
    return receipts, [str(s) for s in deferred]


def _partition_seed_packs(
    shards: list[tuple[str, bytes]],
    *,
    lanes: int = PACK_CONCURRENCY,
    max_shards: int = SEED_PACK_MAX_SHARDS,
    max_bytes: int = SEED_PACK_MAX_BYTES,
) -> list[list[tuple[str, bytes]]]:
    """Spread shards into balanced seed packs across up to `lanes` concurrent uploads."""
    if not shards:
        return []
    exclusive: list[list[tuple[str, bytes]]] = []
    normal: list[tuple[str, bytes]] = []
    for item in shards:
        if len(item[1]) >= LARGE_SHARD_BYTES:
            exclusive.append([item])
        else:
            normal.append(item)

    packs: list[list[tuple[str, bytes]]] = []
    if normal:
        target_lanes = max(1, min(lanes, len(normal)))
        total_wire_bytes = (
            sum(
                PACK_FRAME_OVERHEAD_BYTES + len(sid.encode("utf-8")) + len(b)
                for sid, b in normal
            )
            + PACK_OVERHEAD_BYTES * target_lanes
        )
        lane_byte_cap = min(max_bytes, max(256 * 1024, math.ceil(total_wire_bytes / target_lanes)))
        lane_shard_cap = min(max_shards, max(1, math.ceil(len(normal) / target_lanes)))
        cur: list[tuple[str, bytes]] = []
        cur_bytes = PACK_OVERHEAD_BYTES
        for item in normal:
            frame_size = (
                PACK_FRAME_OVERHEAD_BYTES + len(item[0].encode("utf-8")) + len(item[1])
            )
            if cur and (len(cur) >= lane_shard_cap or cur_bytes + frame_size > lane_byte_cap):
                packs.append(cur)
                cur = []
                cur_bytes = PACK_OVERHEAD_BYTES
            cur.append(item)
            cur_bytes += frame_size
        if cur:
            packs.append(cur)
    packs.extend(exclusive)
    return packs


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
        content_type: str = "application/json",
    ) -> urllib.request.Request:
        headers = {
            "Authorization": f"Bearer {token}",
            "Accept": accept,
            "User-Agent": "counterpunch-py/0.1.0",
        }
        if body is not None:
            headers["Content-Type"] = content_type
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

    def _fetch_one_pack_batch(
        self, batch: list[str]
    ) -> tuple[dict[str, bytes], dict[str, int], list[str], bool]:
        body = json.dumps({"ids": batch}).encode("utf-8")

        def _make_req(payload_bytes: bytes = body) -> urllib.request.Request:
            return self._build_request(
                f"{self.room_url}/pack",
                method="POST",
                accept=PACK_CONTENT_TYPE,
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
        raw, headers = res
        got, got_receipts, deferred = parse_cpk1_pack_with_receipts(raw)
        is_cloud_pack = headers.get("x-cloud-pack") == "1"
        return got, got_receipts, deferred, is_cloud_pack

    def _fetch_pack_with_receipts(
        self,
        shard_ids: list[str],
        *,
        on_shards_done: Callable[[int], None] | None = None,
    ) -> tuple[dict[str, bytes], dict[str, int]]:
        collected, receipts, _is_cloud_pack = self._fetch_pack_with_metadata(
            shard_ids, on_shards_done=on_shards_done
        )
        return collected, receipts

    def _fetch_pack_with_metadata(
        self,
        shard_ids: list[str],
        *,
        on_shards_done: Callable[[int], None] | None = None,
    ) -> tuple[dict[str, bytes], dict[str, int], bool]:
        if not shard_ids:
            return {}, {}, False
        self._ensure_fresh_room_token()

        pending = list(dict.fromkeys(shard_ids))
        collected: dict[str, bytes] = {}
        receipts: dict[str, int] = {}
        all_cloud_pack = True

        while pending:
            # Spread across up to PACK_CONCURRENCY parallel lanes so edge R2
            # reads run concurrently while respecting PACK_BATCH_SIZE per pack.
            if len(pending) > 1:
                batch_size = min(
                    PACK_BATCH_SIZE,
                    max(1, math.ceil(len(pending) / PACK_CONCURRENCY)),
                )
            else:
                batch_size = 1
            batches = [
                pending[i : i + batch_size]
                for i in range(0, len(pending), batch_size)
            ]
            next_pending: list[str] = []
            progress_in_round = 0

            if len(batches) > 1:
                max_workers = min(PACK_CONCURRENCY, len(batches))
                with concurrent.futures.ThreadPoolExecutor(
                    max_workers=max_workers
                ) as pool:
                    futures = [
                        pool.submit(self._fetch_one_pack_batch, batch)
                        for batch in batches
                    ]
                    for fut in concurrent.futures.as_completed(futures):
                        got, got_receipts, deferred, is_cp = fut.result()
                        all_cloud_pack = all_cloud_pack and is_cp
                        collected.update(got)
                        receipts.update(got_receipts)
                        progress_in_round += len(got)
                        if got and on_shards_done is not None:
                            on_shards_done(len(got))
                        if deferred:
                            next_pending.extend(deferred)
            else:
                got, got_receipts, deferred, is_cp = self._fetch_one_pack_batch(batches[0])
                all_cloud_pack = all_cloud_pack and is_cp
                collected.update(got)
                receipts.update(got_receipts)
                progress_in_round += len(got)
                if got and on_shards_done is not None:
                    on_shards_done(len(got))
                if deferred:
                    next_pending.extend(deferred)

            if next_pending and progress_in_round == 0:
                raise RuntimeError("Counterpunch collab pack hydrate made no progress")
            pending = next_pending

        return collected, receipts, all_cloud_pack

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

    def fetch_shard_updates(
        self,
        shard_ids: list[str],
        *,
        on_shards_done: Callable[[int], None] | None = None,
    ) -> list[tuple[str, bytes]]:
        """Fetch shards via `/pack` plus uncompacted DO live tails when required.

        For `glyph:*` shards that returned a `RECEIPT` frame from `/pack`, the
        room worker already served either the attested R2 seed (when no live
        glyph DO exists) or the tail-folded live DO state via `handleStateDownload`.
        Skipping `/live` for those shards avoids waking per-glyph Durable Objects
        on every load. Non-glyph shards (`font-core`, `features`, `catalog:*`,
        `kerning:*`) and any `glyph:*` shard without a receipt still read `/live`.
        """
        if not shard_ids:
            return []
        requested = list(dict.fromkeys(shard_ids))
        checkpoints, receipts, is_cloud_pack = self._fetch_pack_with_metadata(
            requested, on_shards_done=on_shards_done
        )

        # Only fetch /live tails for non-glyph shards (whose /state does not
        # fold uncompacted tails) or glyph shards that did not come from an
        # authoritative X-Cloud-Pack: 1 / receipted pack response.
        tail_targets = [
            sid
            for sid in requested
            if not (
                sid.startswith("glyph:")
                and sid in checkpoints
                and (is_cloud_pack or sid in receipts)
            )
        ]

        tails_by_sid: dict[str, list[bytes]] = {}
        if len(tail_targets) > 1:
            max_workers = min(8, len(tail_targets))
            with concurrent.futures.ThreadPoolExecutor(max_workers=max_workers) as pool:
                futures = {
                    sid: pool.submit(self.fetch_live_tail, sid, receipts.get(sid, 0))
                    for sid in tail_targets
                }
                for sid in tail_targets:
                    tails_by_sid[sid] = futures[sid].result()
        elif len(tail_targets) == 1:
            sid = tail_targets[0]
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

    def hydrate_all_shards(
        self,
        *,
        progress: bool | ProgressCallback | None = False,
        reporter: CloudProgressReporter | None = None,
    ) -> list[tuple[str, bytes]]:
        """Hydrate `font-core`, any Room Layout 2 shards, and all `glyph:<uuid>` shards."""
        rep = reporter or CloudProgressReporter("Loading cloud font", progress)
        rep.update("Connecting…", 0, 0)
        self.acquire_room_token()
        all_updates: list[tuple[str, bytes]] = []
        rep.update("Loading font metadata…", 0, 1)
        initial_structural_shards = [
            "font-core",
            "features",
            "font-deps",
            "catalog:0",
            "kerning:0",
        ]
        initial_updates = self.fetch_shard_updates(initial_structural_shards)
        core_raws = [raw for sid, raw in initial_updates if sid == "font-core" and raw]
        if not core_raws:
            raise RuntimeError(f"Cloud room '{self.asset_id}' has no 'font-core' shard")

        discovered = json.loads(_core.discover_cloud_core_shards(core_raws))
        layout_ids: list[str] = list(dict.fromkeys(discovered.get("layout_shard_ids", [])))
        glyph_ids: list[str] = list(dict.fromkeys(discovered.get("glyph_shard_ids", [])))

        prefetched_set = set(initial_structural_shards)
        layout_id_set = set(layout_ids)
        all_updates.extend(
            (sid, raw)
            for sid, raw in initial_updates
            if sid in ("font-core", "font-deps") or sid in layout_id_set
        )
        if not any(sid == "font-deps" for sid, _ in all_updates):
            # Empty bytes tell the core that this room has none yet.
            all_updates.append(("font-deps", b""))

        remaining_layout_ids = [sid for sid in layout_ids if sid not in prefetched_set]
        if remaining_layout_ids:
            rep.update(
                "Loading layout shards…",
                1 + len(layout_ids) - len(remaining_layout_ids),
                1 + len(layout_ids),
            )
            layout_updates = self.fetch_shard_updates(remaining_layout_ids)
            all_updates.extend(layout_updates)

        catalog_docs = [
            (sid, raw) for sid, raw in all_updates if sid.startswith("catalog:") and raw
        ]
        if catalog_docs:
            cat_glyphs = _core.discover_cloud_catalog_glyphs(catalog_docs)
            glyph_ids = list(dict.fromkeys(glyph_ids + cat_glyphs))

        base_done = 1 + len(layout_ids)
        total_shards = base_done + len(glyph_ids)
        if glyph_ids:
            done_lock = threading.Lock()
            done_count = base_done
            rep.update("Downloading glyphs…", done_count, total_shards)

            def _on_done(n: int) -> None:
                nonlocal done_count
                with done_lock:
                    done_count = min(total_shards, done_count + n)
                    cur = done_count
                rep.update("Downloading glyphs…", cur, total_shards)

            glyph_updates = self.fetch_shard_updates(
                glyph_ids, on_shards_done=_on_done
            )
            all_updates.extend(glyph_updates)

        if reporter is None:
            rep.finish("Loaded", total_shards)
        return all_updates

    def _upload_one_seed_pack(
        self, pack_shards: list[tuple[str, bytes]]
    ) -> tuple[dict[str, dict[str, Any]], list[str]]:
        body = encode_cpk1_seed_pack(pack_shards)

        def _make_req(payload_bytes: bytes = body) -> urllib.request.Request:
            return self._build_request(
                f"{self.room_url}/pack",
                method="POST",
                accept=PACK_CONTENT_TYPE,
                token=self.room_token,
                body=payload_bytes,
                content_type=PACK_CONTENT_TYPE,
            )

        res = self._request_with_retry(
            _make_req,
            allow_token_refresh=True,
            error_label="Counterpunch collab seed pack failed",
            auth_error_label="Counterpunch collab seed pack auth failed",
        )
        assert res is not None
        raw, _headers = res
        return parse_cpk1_seed_response(raw)

    def seed_shards(
        self,
        shards: list[tuple[str, bytes]],
        *,
        progress: bool | ProgressCallback | None = False,
        reporter: CloudProgressReporter | None = None,
    ) -> dict[str, dict[str, Any]]:
        """Upload all seed shards via parallel `PUT /room/:id/pack` requests."""
        if not shards:
            return {}
        self._ensure_fresh_room_token()
        rep = reporter or CloudProgressReporter("Seeding cloud font", progress)
        shards_by_id = dict(shards)
        total = len(shards_by_id)
        pending = list(shards_by_id.items())
        attested: dict[str, dict[str, Any]] = {}
        done_lock = threading.Lock()
        done_count = 0
        rep.update("Uploading shards…", 0, total)

        while pending:
            packs = _partition_seed_packs(pending)
            next_deferred: list[str] = []
            progress_in_round = 0

            def _record(receipts: dict[str, dict[str, Any]], deferred: list[str]) -> None:
                nonlocal done_count, progress_in_round
                with done_lock:
                    new_count = 0
                    for sid, rec in receipts.items():
                        if sid not in attested:
                            new_count += 1
                        attested[sid] = rec
                    done_count = min(total, done_count + new_count)
                    progress_in_round += new_count
                    cur = done_count
                    if deferred:
                        next_deferred.extend(deferred)
                rep.update("Uploading shards…", cur, total)

            if len(packs) > 1:
                max_workers = min(PACK_CONCURRENCY, len(packs))
                with concurrent.futures.ThreadPoolExecutor(
                    max_workers=max_workers
                ) as pool:
                    futures = [
                        pool.submit(self._upload_one_seed_pack, pack)
                        for pack in packs
                    ]
                    for fut in concurrent.futures.as_completed(futures):
                        recs, deferred = fut.result()
                        _record(recs, deferred)
            else:
                recs, deferred = self._upload_one_seed_pack(packs[0])
                _record(recs, deferred)

            missing = [sid for sid, _ in pending if sid not in attested]
            if missing:
                if progress_in_round == 0:
                    sample = ", ".join(missing[:5])
                    raise RuntimeError(
                        f"Counterpunch collab seed pack made no progress; "
                        f"{len(missing)} shard(s) unattested ({sample})"
                    )
                retry_ids = list(
                    dict.fromkeys(
                        [
                            *(
                                sid
                                for sid in next_deferred
                                if sid in shards_by_id and sid not in attested
                            ),
                            *missing,
                        ]
                    )
                )
                pending = [(sid, shards_by_id[sid]) for sid in retry_ids]
            else:
                pending = []

        unattested_final = [sid for sid in shards_by_id if sid not in attested]
        if unattested_final:
            sample = ", ".join(unattested_final[:5])
            raise RuntimeError(
                f"Counterpunch collab seed completed with {len(unattested_final)} "
                f"unattested shard(s) ({sample})"
            )

        if reporter is None:
            rep.finish("Seeded", total)
        return attested

    def abort_pending_asset(self) -> None:
        """Best-effort abort of a `pending_bootstrap` cloud asset after a failed seed."""
        base = self.api_url.rstrip("/")
        url = f"{base}/api/cloud/assets/{self.asset_id}/abort"
        try:
            def _make_req() -> urllib.request.Request:
                return self._build_request(
                    url,
                    method="POST",
                    accept="application/json",
                    token=self.api_token,
                    body=b"{}",
                )

            self._request_with_retry(
                _make_req,
                allow_token_refresh=False,
                ignore_statuses=(404, 409),
                error_label="Counterpunch cloud asset abort failed",
                auth_error_label="Counterpunch cloud asset abort auth failed",
            )
        except Exception:
            pass

    def delete_asset(self) -> None:
        """Delete the cloud asset (`DELETE /api/cloud/assets/:id`)."""
        base = self.api_url.rstrip("/")
        url = f"{base}/api/cloud/assets/{self.asset_id}"

        def _make_req() -> urllib.request.Request:
            return self._build_request(
                url,
                method="DELETE",
                accept="application/json",
                token=self.api_token,
            )

        self._request_with_retry(
            _make_req,
            allow_token_refresh=False,
            ignore_statuses=(404,),
            error_label="Counterpunch cloud asset delete failed",
            auth_error_label="Counterpunch cloud asset delete auth failed",
        )

    def push_shard_update(
        self,
        shard_id: str,
        update_bytes: bytes,
        *,
        glyph_meta: dict[str, object] | None = None,
    ) -> dict[str, object]:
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
                    glyph_meta=glyph_meta,
                )
                self._inflight_multipart[mp_key] = (base_txn_id, part_hashes, part_index + 1)
            self._inflight_multipart.pop(mp_key, None)
            return last_res
        # CT-27: Single-part push purges any stale multipart state for this shard.
        for key in [k for k in self._inflight_multipart if k[0] == shard_id]:
            self._inflight_multipart.pop(key, None)
        for key in [k for k in self._inflight_push_seq if k[0] == shard_id and k[2] > 1]:
            self._inflight_push_seq.pop(key, None)
        return self._push_single_shard_update(shard_id, update_bytes, glyph_meta=glyph_meta)

    def _push_single_shard_update(
        self,
        shard_id: str,
        update_bytes: bytes,
        *,
        part_index: int = 0,
        part_total: int = 1,
        base_txn_id: str | None = None,
        glyph_meta: dict[str, object] | None = None,
    ) -> dict[str, object]:
        """Push one sized Yjs v1 update to `POST /room/:id/shards/:path/live`."""
        self._ensure_fresh_room_token()

        inflight_key = (shard_id, part_index, part_total)
        update_sha256 = hashlib.sha256(update_bytes).hexdigest()
        cached = self._inflight_push_seq.get(inflight_key)
        if (
            cached is not None
            and cached[2] == update_sha256
            and (base_txn_id is None or cached[1] == base_txn_id)
        ):
            assigned_seq, root_txn_id, _cached_sha256 = cached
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
        glyph_name: str | None = None
        changed_layer_ids: list[str] = []
        root_changed = True
        if is_glyph_shard and isinstance(glyph_meta, dict):
            raw_name = glyph_meta.get("glyph_name")
            raw_layers = glyph_meta.get("changed_layer_ids")
            if isinstance(raw_name, str) and raw_name:
                glyph_name = raw_name
            if isinstance(raw_layers, list):
                changed_layer_ids = [
                    str(lid) for lid in raw_layers if isinstance(lid, str) and lid
                ]
            root_changed = bool(glyph_meta.get("root_changed", True))

        use_layer_scoped_meta = (
            is_glyph_shard
            and not root_changed
            and glyph_name is not None
            and len(changed_layer_ids) > 0
        )

        changes: list[dict[str, object]] = []
        if is_glyph_shard:
            if use_layer_scoped_meta:
                for lid in changed_layer_ids:
                    changes.append({"path": f"glyphs.{glyph_name}:layers.{lid}", "op": "set"})
        else:
            if shard_id == "features":
                changes.append({"path": "features", "op": "set"})
            elif shard_id == "font-deps":
                changes.append({"path": "fontDeps", "op": "set"})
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
                    "format_specific",
                ):
                    changes.append({"path": key, "op": "set"})
        metadata: dict[str, object] = {
            "editType": "outline" if is_glyph_shard else "font",
            "editSource": "counterpunch-py",
            "compileChangeSource": "remote",
            "changedGlyphNames": [glyph_name] if use_layer_scoped_meta and glyph_name else [],
            "changedLayerIds": list(changed_layer_ids) if use_layer_scoped_meta else [],
            "workerReplayTargets": [],
            "historyItemId": root_txn_id,
            "historyAction": "edit",
            "undoScope": (
                "layer"
                if use_layer_scoped_meta and len(changed_layer_ids) == 1
                else ("glyph" if is_glyph_shard else "font")
            ),
        }
        if is_glyph_shard and not use_layer_scoped_meta:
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
    progress: bool | ProgressCallback | None = False,
    reporter: CloudProgressReporter | None = None,
) -> tuple[CloudSession, list[tuple[str, bytes]]]:
    """Create a `CloudSession` and hydrate all shards for `room_id`."""
    base = (api_url or os.environ.get("COUNTERPUNCH_API_URL") or DEFAULT_API_URL).rstrip("/")
    session = CloudSession(
        asset_id=room_id,
        api_token=token,
        api_url=base,
        read_only=read_only,
    )
    docs = session.hydrate_all_shards(progress=progress, reporter=reporter)
    return session, docs


def seed_cloud_room(
    name: str,
    shards: list[tuple[str, bytes]],
    *,
    token: str,
    api_url: str | None = None,
    progress: bool | ProgressCallback | None = False,
    reporter: CloudProgressReporter | None = None,
) -> tuple[CloudSession, str]:
    """Create a new cloud asset, upload all Room Layout 2 seed shards, and finalize it."""
    base = (api_url or os.environ.get("COUNTERPUNCH_API_URL") or DEFAULT_API_URL).rstrip("/")
    rep = reporter or CloudProgressReporter("Seeding cloud font", progress)
    total = len(shards)
    glyph_count = sum(1 for sid, _ in shards if sid.startswith("glyph:"))
    total_bytes = sum(len(b) for _, b in shards)

    bootstrap = CloudSession(
        asset_id="",
        api_token=token,
        api_url=base,
        read_only=False,
    )

    rep.update("Creating cloud asset…", 0, total)
    create_body = json.dumps(
        {
            "name": name,
            "estimatedGlyphCount": glyph_count,
            "estimatedSeedBytes": total_bytes,
        }
    ).encode("utf-8")

    def _make_create_req() -> urllib.request.Request:
        return bootstrap._build_request(
            f"{base}/api/cloud/assets",
            method="POST",
            accept="application/json",
            token=token,
            body=create_body,
        )

    res = bootstrap._request_with_retry(
        _make_create_req,
        allow_token_refresh=False,
        error_label="Counterpunch cloud asset creation failed",
        auth_error_label="Counterpunch cloud auth failed",
    )
    assert res is not None
    raw, _headers = res
    payload = json.loads(raw.decode("utf-8"))
    asset_id = str((payload.get("asset") or {}).get("id") or "")
    if not asset_id:
        raise RuntimeError(f"Invalid cloud asset creation response: {payload}")

    session = CloudSession(
        asset_id=asset_id,
        api_token=token,
        api_url=base,
        read_only=False,
    )
    try:
        session.acquire_room_token()
        session.seed_shards(shards, reporter=rep)
        rep.update("Finalizing…", total, total)
        finalize_body = json.dumps(
            {"shardIds": [sid for sid, _ in shards]}
        ).encode("utf-8")

        def _make_finalize_req() -> urllib.request.Request:
            return session._build_request(
                f"{base}/api/cloud/assets/{asset_id}/finalize",
                method="POST",
                accept="application/json",
                token=token,
                body=finalize_body,
            )

        session._request_with_retry(
            _make_finalize_req,
            allow_token_refresh=False,
            error_label="Counterpunch cloud asset finalize failed",
            auth_error_label="Counterpunch cloud finalize auth failed",
        )
    except Exception:
        session.abort_pending_asset()
        raise

    if reporter is None:
        rep.finish("Seeded", total)
    return session, asset_id
