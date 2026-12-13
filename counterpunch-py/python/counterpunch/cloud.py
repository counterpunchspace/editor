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
from dataclasses import dataclass, field
import json
import os
import ssl
import struct
import time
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


def decode_collab_live_frames(data: bytes) -> list[bytes]:
    """Decode binary framed response from `GET /room/:id/shards/:path/live`.

    Each outer frame is a 16-byte big-endian header `(u32 type, u64 logId, u32 len)`
    followed by `len` bytes of payload:
      - type 1: checkpoint metadata JSON (ignored here)
      - type 2: tail chunk frame with 12-byte header `(u32 chunkIndex, u32 totalChunks, u32 txnLen)`
        + `txnLen`-byte UTF-8 transaction ID + raw Yjs v1 update chunk bytes
      - type 3: terminal frame
    """
    updates: list[bytes] = []
    pending_chunks: dict[str, tuple[list[bytes | None], int]] = {}
    pos = 0
    n = len(data)
    while pos + 16 <= n:
        frame_type, log_id, payload_len = struct.unpack_from(">IQI", data, pos)
        pos += 16
        end = pos + payload_len
        if end > n:
            raise RuntimeError(
                f"Truncated collab live frame at byte {pos - 16} (claimed {payload_len} bytes)"
            )
        payload = data[pos:end]
        pos = end
        if frame_type == 2 and payload:
            if len(payload) < 12:
                raise RuntimeError(
                    f"Collab live tail row {log_id} shorter than 12-byte chunk header ({len(payload)} bytes)"
                )
            chunk_index, total_chunks_raw, txn_len = struct.unpack_from(">III", payload, 0)
            total_chunks = max(1, total_chunks_raw)
            if 12 + txn_len > len(payload):
                raise RuntimeError(
                    f"Collab live tail row {log_id} txnLen {txn_len} exceeds payload length {len(payload)}"
                )
            if chunk_index >= total_chunks:
                raise RuntimeError(
                    f"Collab live tail row {log_id} has chunkIndex {chunk_index} >= totalChunks {total_chunks}"
                )
            txn_id = payload[12 : 12 + txn_len].decode("utf-8", errors="replace")
            blob = payload[12 + txn_len :]
            if total_chunks <= 1:
                if blob:
                    updates.append(blob)
            else:
                key = txn_id or str(log_id)
                chunks, received = pending_chunks.get(key, ([None] * total_chunks, 0))
                if chunks[chunk_index] is None:
                    chunks[chunk_index] = blob
                    received += 1
                if received == total_chunks:
                    pending_chunks.pop(key, None)
                    assembled = b"".join(c for c in chunks if c is not None)
                    if assembled:
                        updates.append(assembled)
                else:
                    pending_chunks[key] = (chunks, received)
        elif frame_type == 3:
            break
    return updates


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
    """Parse a Counterpunch `CPK1` binary shard-pack response.

    Returns `(shards_by_id, through_log_id_by_shard, deferred_shard_ids)`.
    """
    if len(data) < 4 or data[:4] != PACK_MAGIC:
        raise RuntimeError(f"Invalid CPK1 pack response (header={data[:4]!r})")
    pos = 4
    n = len(data)
    shards: dict[str, bytes] = {}
    receipts: dict[str, int] = {}
    deferred: list[str] = []

    while pos + 8 <= n:
        frame_type, flags, id_len, payload_len = struct.unpack_from(">BBHI", data, pos)
        pos += 8
        if pos + id_len + PACK_DIGEST_BYTES + payload_len > n:
            raise RuntimeError("Truncated CPK1 pack frame")
        shard_id = data[pos : pos + id_len].decode("utf-8")
        pos += id_len
        pos += PACK_DIGEST_BYTES  # 32-byte SHA-256 digest
        payload = data[pos : pos + payload_len]
        pos += payload_len

        if frame_type == PACK_FRAME_SHARD:
            missing = bool(flags & 1)
            if not missing:
                shards[shard_id] = payload
        elif frame_type == PACK_FRAME_RECEIPT:
            try:
                info = json.loads(payload.decode("utf-8"))
                through = info.get("throughLogId")
                sid = str(info.get("shardId") or shard_id)
                if sid and isinstance(through, int) and through >= 0:
                    receipts[sid] = through
            except Exception:
                pass
        elif frame_type == PACK_FRAME_DEFERRED:
            info = json.loads(payload.decode("utf-8"))
            for sid in info.get("shardIds", []):
                deferred.append(str(sid))
        elif frame_type == PACK_FRAME_ERROR:
            err = json.loads(payload.decode("utf-8"))
            raise RuntimeError(f"Collab pack error on shard {shard_id!r}: {err}")
        elif frame_type == PACK_FRAME_END:
            break

    return shards, receipts, deferred


def parse_cpk1_pack(data: bytes) -> tuple[dict[str, bytes], list[str]]:
    """Parse a Counterpunch `CPK1` binary shard-pack response.

    Returns `(shards_by_id, deferred_shard_ids)`.
    """
    shards, _receipts, deferred = parse_cpk1_pack_with_receipts(data)
    return shards, deferred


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

    def _ensure_fresh_room_token(self) -> None:
        if (
            not self.room_token
            or not self.room_url
            or (time.monotonic() - self.room_token_acquired_at) > ROOM_TOKEN_REFRESH_AGE_SECONDS
        ):
            self.acquire_room_token()

    def acquire_room_token(self) -> None:
        base = self.api_url.rstrip("/")
        url = f"{base}/api/cloud/assets/{self.asset_id}/room-token"
        body = json.dumps({"roomLayout": 2, "readOnly": self.read_only}).encode("utf-8")
        req = urllib.request.Request(
            url,
            data=body,
            headers={
                "Authorization": f"Bearer {self.api_token}",
                "Content-Type": "application/json",
                "Accept": "application/json",
                "User-Agent": "counterpunch-py/0.1.0",
            },
            method="POST",
        )
        try:
            with urllib.request.urlopen(req, timeout=60, context=_make_ssl_context(url)) as resp:
                payload = json.loads(resp.read().decode("utf-8"))
        except urllib.error.HTTPError as exc:
            err_body = exc.read().decode("utf-8", errors="replace")
            if exc.code in (401, 403):
                raise PermissionError(
                    f"Counterpunch cloud auth failed ({exc.code}): {err_body}"
                ) from exc
            raise RuntimeError(
                f"Counterpunch room-token request failed ({exc.code}): {err_body}"
            ) from exc

        token = payload.get("token")
        room_url = payload.get("roomUrl")
        if not token or not room_url:
            raise RuntimeError(f"Invalid room-token response: {payload}")
        self.room_token = str(token)
        self.room_url = str(room_url).rstrip("/")
        self.role = str(payload.get("role", ""))
        self.room_token_acquired_at = time.monotonic()

    def fetch_pack_shards(self, shard_ids: list[str]) -> dict[str, bytes]:
        if not shard_ids:
            return {}
        self._ensure_fresh_room_token()

        pending = list(dict.fromkeys(shard_ids))
        collected: dict[str, bytes] = {}

        while pending:
            batch = pending[:PACK_BATCH_SIZE]
            pending = pending[PACK_BATCH_SIZE:]
            body = json.dumps({"ids": batch}).encode("utf-8")

            raw: bytes | None = None
            for attempt in range(2):
                url = f"{self.room_url}/pack"
                req = urllib.request.Request(
                    url,
                    data=body,
                    headers={
                        "Authorization": f"Bearer {self.room_token}",
                        "Content-Type": "application/json",
                        "Accept": "application/vnd.counterpunch.shard-pack",
                        "User-Agent": "counterpunch-py/0.1.0",
                    },
                    method="POST",
                )
                try:
                    with urllib.request.urlopen(
                        req, timeout=60, context=_make_ssl_context(url)
                    ) as resp:
                        raw = resp.read()
                    break
                except urllib.error.HTTPError as exc:
                    err_body = exc.read().decode("utf-8", errors="replace")
                    if exc.code in (401, 403):
                        if attempt == 0:
                            self.acquire_room_token()
                            continue
                        raise PermissionError(
                            f"Counterpunch collab pack auth failed ({exc.code}): {err_body}"
                        ) from exc
                    raise RuntimeError(
                        f"Counterpunch collab pack request failed ({exc.code}): {err_body}"
                    ) from exc

            assert raw is not None
            got, _receipts, deferred = parse_cpk1_pack_with_receipts(raw)
            collected.update(got)
            if deferred:
                pending = deferred + pending

        return collected

    def fetch_live_tail(self, shard_id: str, after_log_id: int = 0) -> list[bytes]:
        """Fetch uncompacted live Durable Object updates for `shard_id` after `after_log_id`."""
        self._ensure_fresh_room_token()
        encoded_shard = urllib.parse.quote(shard_id, safe="")
        for attempt in range(2):
            url = (
                f"{self.room_url}/shards/{encoded_shard}/live"
                f"?afterLogId={int(after_log_id)}&rebaseline=state"
            )
            req = urllib.request.Request(
                url,
                headers={
                    "Authorization": f"Bearer {self.room_token}",
                    "Accept": "application/octet-stream, application/json",
                    "User-Agent": "counterpunch-py/0.1.0",
                },
                method="GET",
            )
            try:
                with urllib.request.urlopen(
                    req, timeout=60, context=_make_ssl_context(url)
                ) as resp:
                    raw = resp.read()
                    catch_up = (resp.headers.get("X-Catch-Up") or "").lower()
                    content_type = (resp.headers.get("Content-Type") or "").lower()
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
            except urllib.error.HTTPError as exc:
                err_body = exc.read().decode("utf-8", errors="replace")
                if exc.code in (404, 501):
                    return []
                if exc.code in (401, 403) and attempt == 0:
                    self.acquire_room_token()
                    continue
                if exc.code in (401, 403):
                    raise PermissionError(
                        f"Counterpunch collab live-tail auth failed ({exc.code}): {err_body}"
                    ) from exc
                raise RuntimeError(
                    f"Counterpunch collab live-tail request failed for {shard_id!r} ({exc.code}): {err_body}"
                ) from exc
        return []

    def fetch_shard_updates(self, shard_ids: list[str]) -> list[tuple[str, bytes]]:
        """Fetch compacted checkpoints via `/pack` plus uncompacted DO live tails for non-glyph shards.

        `/pack` folds the DO journal tail for `glyph:*` shards automatically,
        but serves only R2 checkpoints for `font-core`, `features`, `catalog:*`,
        and `kerning:*`. Fetching `/live?afterLogId=<throughLogId>` for non-glyph
        shards ensures live uncompacted browser edits are always seen.
        """
        if not shard_ids:
            return []
        self._ensure_fresh_room_token()

        requested = list(dict.fromkeys(shard_ids))
        pending = list(requested)
        checkpoints: dict[str, bytes] = {}
        receipts: dict[str, int] = {}

        while pending:
            batch = pending[:PACK_BATCH_SIZE]
            pending = pending[PACK_BATCH_SIZE:]
            body = json.dumps({"ids": batch}).encode("utf-8")

            raw: bytes | None = None
            for attempt in range(2):
                url = f"{self.room_url}/pack"
                req = urllib.request.Request(
                    url,
                    data=body,
                    headers={
                        "Authorization": f"Bearer {self.room_token}",
                        "Content-Type": "application/json",
                        "Accept": "application/vnd.counterpunch.shard-pack",
                        "User-Agent": "counterpunch-py/0.1.0",
                    },
                    method="POST",
                )
                try:
                    with urllib.request.urlopen(
                        req, timeout=60, context=_make_ssl_context(url)
                    ) as resp:
                        raw = resp.read()
                    break
                except urllib.error.HTTPError as exc:
                    err_body = exc.read().decode("utf-8", errors="replace")
                    if exc.code in (401, 403):
                        if attempt == 0:
                            self.acquire_room_token()
                            continue
                        raise PermissionError(
                            f"Counterpunch collab pack auth failed ({exc.code}): {err_body}"
                        ) from exc
                    raise RuntimeError(
                        f"Counterpunch collab pack request failed ({exc.code}): {err_body}"
                    ) from exc

            assert raw is not None
            got, got_receipts, deferred = parse_cpk1_pack_with_receipts(raw)
            checkpoints.update(got)
            receipts.update(got_receipts)
            if deferred:
                pending = deferred + pending

        updates: list[tuple[str, bytes]] = []
        for sid in requested:
            ckpt = checkpoints.get(sid)
            if ckpt:
                updates.append((sid, ckpt))
            # CT-17: Always fetch the uncompacted DO live tail after `throughLogId`
            # for every shard (including `glyph:*`). `/pack` can serve an R2-only
            # checkpoint when `listLiveGlyphRooms` omits a shard or a live write
            # lands right after the pack manifest read; when the tail is already
            # folded through `throughLogId`, `/live?afterLogId=<throughLogId>`
            # returns empty cleanly.
            tail_updates = self.fetch_live_tail(sid, receipts.get(sid, 0))
            for tail_bytes in tail_updates:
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

        layout_ids: list[str] = []
        glyph_ids: list[str] = []
        for _sid, raw in core_updates:
            discovered = json.loads(_core.discover_cloud_core_shards(raw))
            for lid in discovered.get("layout_shard_ids", []):
                if lid not in layout_ids:
                    layout_ids.append(lid)
            for gid in discovered.get("glyph_shard_ids", []):
                if gid not in glyph_ids:
                    glyph_ids.append(gid)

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
        """Push one incremental Yjs v1 update to `POST /room/:id/shards/:path/live`."""
        self._ensure_fresh_room_token()

        self.seq += 1
        shard_path = shard_id.replace(":", "/")
        txn_id = f"{self.client_id}:{self.seq}:{uuid.uuid4().hex[:8]}"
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
                    "first_kern_groups",
                    "second_kern_groups",
                    "upm",
                    "version",
                    "features",
                ):
                    changes.append({"path": key, "op": "set"})
        metadata: dict[str, object] = {
            "editType": "outline" if is_glyph_shard else "font",
            "editSource": "counterpunch-py",
            "compileChangeSource": "remote",
            "changedGlyphNames": [],
            "changedLayerIds": [],
            "workerReplayTargets": [],
            "historyItemId": txn_id,
            "historyAction": "edit",
            "undoScope": "glyph" if is_glyph_shard else "font",
        }
        if is_glyph_shard:
            metadata["allGlyphsChanged"] = True
        envelope: dict[str, object] = {
            "schemaVersion": 1,
            "transactionId": txn_id,
            "localSequence": self.seq,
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
        if is_glyph_shard:
            envelope["glyphRevision"] = txn_id

        body = json.dumps(
            {
                "clientId": self.client_id,
                "seq": self.seq,
                "clientTransactionId": txn_id,
                "collaborationMessages": [envelope],
                "update": base64.b64encode(update_bytes).decode("ascii"),
            }
        ).encode("utf-8")

        for attempt in range(2):
            url = f"{self.room_url}/shards/{shard_path}/live"
            req = urllib.request.Request(
                url,
                data=body,
                headers={
                    "Authorization": f"Bearer {self.room_token}",
                    "Content-Type": "application/json",
                    "Accept": "application/json",
                    "User-Agent": "counterpunch-py/0.1.0",
                },
                method="POST",
            )
            try:
                with urllib.request.urlopen(req, timeout=60, context=_make_ssl_context(url)) as resp:
                    raw = resp.read().decode("utf-8", errors="replace")
                    return json.loads(raw) if raw.strip() else {"ok": True}
            except urllib.error.HTTPError as exc:
                err_body = exc.read().decode("utf-8", errors="replace")
                if exc.code in (401, 403):
                    if attempt == 0:
                        self.acquire_room_token()
                        continue
                    raise PermissionError(
                        f"Counterpunch collab push denied ({exc.code}) on shard '{shard_id}': {err_body}"
                    ) from exc
                raise RuntimeError(
                    f"Counterpunch collab push failed ({exc.code}) on shard '{shard_id}': {err_body}"
                ) from exc
        raise RuntimeError(f"Counterpunch collab push failed on shard '{shard_id}'")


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
