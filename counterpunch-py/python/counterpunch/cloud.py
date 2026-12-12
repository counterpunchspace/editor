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


def parse_cpk1_pack(data: bytes) -> tuple[dict[str, bytes], list[str]]:
    """Parse a Counterpunch `CPK1` binary shard-pack response.

    Returns `(shards_by_id, deferred_shard_ids)`.
    """
    if len(data) < 4 or data[:4] != PACK_MAGIC:
        raise RuntimeError(f"Invalid CPK1 pack response (header={data[:4]!r})")
    pos = 4
    n = len(data)
    shards: dict[str, bytes] = {}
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
        elif frame_type == PACK_FRAME_DEFERRED:
            info = json.loads(payload.decode("utf-8"))
            for sid in info.get("shardIds", []):
                deferred.append(str(sid))
        elif frame_type == PACK_FRAME_ERROR:
            err = json.loads(payload.decode("utf-8"))
            raise RuntimeError(f"Collab pack error on shard {shard_id!r}: {err}")
        elif frame_type == PACK_FRAME_END:
            break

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
            got, deferred = parse_cpk1_pack(raw)
            collected.update(got)
            if deferred:
                pending = deferred + pending

        return collected

    def hydrate_all_shards(self) -> list[tuple[str, bytes]]:
        """Hydrate `font-core`, any Room Layout 2 shards, and all `glyph:<uuid>` shards."""
        self.acquire_room_token()
        shards = self.fetch_pack_shards(["font-core"])
        core_bytes = shards.get("font-core")
        if not core_bytes:
            raise RuntimeError(f"Cloud room '{self.asset_id}' has no 'font-core' shard")

        discovered = json.loads(_core.discover_cloud_core_shards(core_bytes))
        layout_ids: list[str] = list(discovered.get("layout_shard_ids", []))
        glyph_ids: list[str] = list(discovered.get("glyph_shard_ids", []))

        if layout_ids:
            layout_shards = self.fetch_pack_shards(layout_ids)
            shards.update(layout_shards)
            catalog_docs = [
                (sid, raw) for sid, raw in layout_shards.items() if sid.startswith("catalog:")
            ]
            if catalog_docs:
                cat_glyphs = _core.discover_cloud_catalog_glyphs(catalog_docs)
                glyph_ids = list(dict.fromkeys(glyph_ids + cat_glyphs))

        if glyph_ids:
            glyph_shards = self.fetch_pack_shards(glyph_ids)
            shards.update(glyph_shards)

        return list(shards.items())

    def push_shard_update(self, shard_id: str, update_bytes: bytes) -> dict[str, object]:
        """Push one incremental Yjs v1 update to `POST /room/:id/shards/:path/live`."""
        self._ensure_fresh_room_token()

        self.seq += 1
        shard_path = shard_id.replace(":", "/")
        body = json.dumps(
            {
                "clientId": self.client_id,
                "seq": self.seq,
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
