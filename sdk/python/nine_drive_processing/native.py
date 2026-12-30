"""Native v2 media, compression and AI transports.

These APIs deliberately expose the different namespace protocols rather than
pretending their claims, inputs or result formats are interchangeable.
"""
from __future__ import annotations

import http.client
import hashlib
import hmac
import re
import time
from dataclasses import dataclass, field
from typing import Any, Callable
from urllib.parse import quote, urlsplit

from .client import (API_TIMEOUT, CHUNK_SIZE, MAX_ERROR_BYTES, MAX_JSON_BYTES,
    TRANSFER_TIMEOUT, ApiError, Config, LeaseLost, ProtocolError, TransportError,
    ValidationError, _encode_json, _extract_code, _is_secret, _parse_json_object,
    _read_bounded, _normalize_url, _read_input_length, _conditional_create_conflict, _verify_upload, _dated_input, Client)

MEDIA_TASKS = ("image.thumbnail", "video.thumbnail")
COMPRESSION_TASKS = ("image.compress", "video.compress")
AI_TASKS = ("image.ocr", "image.caption", "image.classification", "image.object_detection", "image.embedding", "face.analysis")
AI_SCHEMA_VERSION = 4
_PINNED_AI_TASKS = ("face.analysis", "image.embedding")
_MODEL_PART = re.compile(r"[a-zA-Z0-9][a-zA-Z0-9._/-]{0,95}")
_PROFILE_DIGEST = re.compile(r"[0-9a-f]{64}")


def _is_preview_webp(data: bytes) -> bool:
    if len(data) < 20 or data[:4] != b"RIFF" or data[8:12] != b"WEBP" or int.from_bytes(data[4:8], "little") != len(data) - 8:
        return False
    offset, image_count = 12, 0
    while offset < len(data):
        if offset + 8 > len(data):
            return False
        kind = data[offset:offset + 4]
        size = int.from_bytes(data[offset + 4:offset + 8], "little")
        start, end = offset + 8, offset + 8 + size
        if end > len(data) or end + (size & 1) > len(data):
            return False
        chunk = data[start:end]
        if kind in (b"EXIF", b"XMP ", b"ICCP", b"ANIM", b"ANMF"):
            return False
        if kind == b"VP8X" and (size != 10 or chunk[0] & 2):
            return False
        if kind == b"VP8 ":
            if size < 10 or chunk[3:6] != b"\x9d\x01\x2a" or not (int.from_bytes(chunk[6:8], "little") & 0x3fff) or not (int.from_bytes(chunk[8:10], "little") & 0x3fff):
                return False
            image_count += 1
        elif kind == b"VP8L":
            if size < 5 or chunk[0] != 0x2f:
                return False
            image_count += 1
        offset = end + (size & 1)
    return offset == len(data) and image_count == 1


@dataclass(slots=True)
class NativeLease:
    job: dict[str, Any]
    token: str = field(repr=False)
    expires_at: float = field(repr=False)


class NativeClient:
    """Low-level client for a single native v2 credential plane.

    AI credentials must first be exchanged for a session with ``session``;
    use a new client with that session token for subsequent calls.
    """
    def __init__(self, url: str, token: str, namespace: str, *, allow_insecure_http: bool = False,
                 profile_digest_for: Callable[[tuple[str, str, str]], str | None] | None = None):
        if namespace not in ("media", "compression", "ai"):
            raise ValidationError("Unsupported worker namespace.")
        if not _is_secret(token):
            raise ValidationError("Invalid worker bearer token.")
        # Reuse processing's strict origin and path validation without accepting
        # an accidental namespace suffix as a prefix.
        suffix = "/worker/v2/" + namespace
        if not isinstance(url, str):
            raise ValidationError("Invalid worker API URL.")
        url = url.rstrip("/")
        if any(url.endswith("/worker/v2/" + other) for other in ("processing", "media", "compression", "ai") if other != namespace):
            raise ValidationError("Worker URL does not match namespace.")
        base = url[:-len(suffix)] if url.endswith(suffix) else url
        normalized = _normalize_url(base, allow_insecure_http)
        normalized = normalized[:-len("processing")] + namespace
        self._config = Config.__new__(Config)
        object.__setattr__(self._config, "url", normalized)
        object.__setattr__(self._config, "token", token)
        object.__setattr__(self._config, "allow_insecure_http", allow_insecure_http)
        self.namespace = namespace
        self._profile_digest_for = profile_digest_for

    def _connection(self, timeout: float):
        from .client import Client
        return Client._connect(self, timeout)

    @property
    def config(self):
        return self._config

    def _path(self, lease: NativeLease, suffix: str) -> str:
        if not isinstance(lease, NativeLease) or not _is_secret(lease.token):
            raise ValidationError("Invalid worker lease.")
        job_id = lease.job.get("id") if isinstance(lease.job, dict) else None
        if not isinstance(job_id, str) or not re.fullmatch(r"[A-Za-z0-9_-]{1,128}", job_id):
            raise ValidationError("Invalid worker lease.")
        if time.monotonic() >= lease.expires_at:
            raise LeaseLost()
        return "/jobs/" + quote(job_id, safe="") + suffix

    def _request(self, method: str, path: str, *, body: bytes | None = None,
                 lease: NativeLease | None = None, headers: dict[str, str] | None = None,
                 timeout: float = API_TIMEOUT, limit: int = MAX_JSON_BYTES, allow_readback: bool = False) -> tuple[int, bytes, dict[str, str]]:
        request_headers = {"Authorization": "Bearer " + self.config.token, "Connection": "close", "Accept-Encoding": "identity"}
        check = self._pin(lease) if lease is not None else None
        if lease is not None:
            request_headers["X-Worker-Lease"] = lease.token
        if headers:
            request_headers.update(headers)
        if self.namespace == "ai":
            request_headers["X-AI-Schema-Version"] = str(AI_SCHEMA_VERSION)
        conn = self._connection(timeout)
        try:
            conn.request(method, urlsplit(self.config.url).path + path, body=body, headers=request_headers)
            response = conn.getresponse()
            status = response.status
            data = _read_bounded(response, limit if status in (200, 201, 204) else MAX_ERROR_BYTES)
            response_headers = {k.lower(): v for k, v in response.getheaders()}
            response.close()
        except ProtocolError:
            raise
        except (http.client.HTTPException, OSError, ValueError):
            raise TransportError("Could not reach the worker API.") from None
        finally:
            conn.close()
        if status not in (200, 201, 204) and not (status == 202 and allow_readback):
            error = ApiError(status, _extract_code(data))
            if lease is not None and error.lease_lost:
                lease.expires_at = 0
            raise error
        if check is not None:
            check()
        return status, data, response_headers

    def _json(self, method: str, path: str, payload: object | None = None, lease: NativeLease | None = None, *, timeout: float = API_TIMEOUT) -> dict[str, Any]:
        body = _encode_json(payload) if payload is not None else None
        status, data, _ = self._request(method, path, body=body, lease=lease,
            headers={"Content-Type": "application/json"} if body is not None else None, timeout=timeout)
        if status == 204:
            if data:
                raise ProtocolError()
            return {}
        return _parse_json_object(data)

    def session(self) -> dict[str, Any]:
        if self.namespace != "ai":
            raise ValidationError("Sessions are only available for AI workers.")
        return self._json("POST", "/session")

    def register(self, enrollment_token: str, grants: list[dict[str, str]]) -> dict[str, Any]:
        if self.namespace != "ai" or not _is_secret(enrollment_token):
            raise ValidationError("Invalid AI enrollment.")
        return self._json("POST", "/register", {"enrollmentToken": enrollment_token, "protocolVersion": 2,
            "aiSchemaVersion": AI_SCHEMA_VERSION, "grants": grants})

    def heartbeat(self, capabilities: dict[str, Any]) -> dict[str, Any]:
        payload = {"protocolVersion": 2, "capabilities": capabilities}
        if self.namespace == "ai":
            payload["aiSchemaVersion"] = AI_SCHEMA_VERSION
        return self._json("POST", "/heartbeat", payload)

    def claim(self, wait_seconds: int = 0, *, max_input_bytes: str | None = None) -> NativeLease | None:
        if type(wait_seconds) is not int or not 0 <= wait_seconds <= 20 or (self.namespace != "ai" and wait_seconds):
            raise ValidationError("Invalid claim wait.")
        if max_input_bytes is not None and (self.namespace != "compression" or not isinstance(max_input_bytes, str)
                or re.fullmatch(r"(?:0|[1-9][0-9]{0,18})", max_input_bytes) is None):
            raise ValidationError("Invalid compression input ceiling.")
        payload = {"waitSeconds": wait_seconds} if self.namespace == "ai" else {}
        if max_input_bytes is not None:
            payload["maxInputBytes"] = max_input_bytes
        started = time.monotonic()
        response = self._json("POST", "/claim", payload, timeout=API_TIMEOUT + wait_seconds)
        if "job" not in response:
            raise ProtocolError()
        raw = response["job"]
        if raw is None:
            return None
        if not isinstance(raw, dict) or not _is_secret(raw.get("leaseToken")):
            raise ProtocolError()
        job = dict(raw)
        token = job.pop("leaseToken")
        tasks = {"media": MEDIA_TASKS, "compression": COMPRESSION_TASKS, "ai": AI_TASKS}[self.namespace]
        if job.get("task") not in tasks or not isinstance(job.get("id"), str) or not re.fullmatch(r"[A-Za-z0-9_-]{1,128}", job["id"]):
            raise ProtocolError()
        if self.namespace == "ai":
            self._validate_ai_claim(job)
        # Use the start of the request as a conservative local deadline.
        # Server checks are authoritative; no proof is ever reused on loss.
        return NativeLease(job, token, started + self._lease_seconds(job))

    def _validate_ai_claim(self, job: dict[str, Any]) -> None:
        if (job.get('task') not in AI_TASKS or type(job.get('schemaVersion')) is not int
                or job['schemaVersion'] != AI_SCHEMA_VERSION):
            raise ProtocolError()
        if job['task'] not in _PINNED_AI_TASKS:
            if 'profileDigest' in job:
                raise ProtocolError()
            return
        model, revision = job.get('modelId'), job.get('modelRevision')
        digest = job.get('profileDigest')
        if (not self._profile_digest_for or type(digest) is not str or not _PROFILE_DIGEST.fullmatch(digest)
                or not all(type(value) is str and _MODEL_PART.fullmatch(value) for value in (model, revision))
                or digest != self._profile_digest_for((job['task'], model, revision))):
            raise ProtocolError()

    def _lease_seconds(self, job: dict[str, Any]) -> int:
        return 50 if self.namespace == "media" and job.get("task") == "image.thumbnail" else 100

    def renew(self, lease: NativeLease, progress: dict[str, int] | None = None) -> dict[str, Any]:
        started = time.monotonic()
        result = self._json("POST", self._path(lease, "/renew"), progress or {}, lease)
        lease.expires_at = started + self._lease_seconds(lease.job)
        return result

    def _pin(self, lease: NativeLease):
        self._path(lease, "")
        token, job = lease.token, lease.job
        job_id, task = job.get("id"), job.get("task")
        def check():
            if lease.token != token or lease.job is not job or job.get("id") != job_id or job.get("task") != task:
                raise LeaseLost()
            self._path(lease, "")
        return check

    def _direct_get(self, lease: NativeLease, ticket: dict[str, Any], expected: int,
                    destination: Any, *, digest: str | None = None, content_type: str | None = None) -> int:
        check = self._pin(lease)
        if type(expected) is not int or expected < 0 or not hasattr(destination, "write"):
            raise ValidationError("Invalid direct input destination or size.")
        etag = ticket.get("etag")
        if etag is not None and (not isinstance(etag, str) or not etag or len(etag) > 2048 or any(ord(c) < 32 or ord(c) == 127 for c in etag)):
            raise ProtocolError()
        modified, source_digest = _dated_input(ticket)
        if modified is not None:
            if digest is not None or self.namespace == "ai":
                raise ProtocolError()
            digest = source_digest
        connection, path = Client._storage(self, ticket.get("url"), TRANSFER_TIMEOUT)
        headers = {"Accept-Encoding": "identity", "Connection": "close"}
        if etag is not None:
            headers["If-Match"] = etag
        if modified is not None:
            headers["If-Unmodified-Since"] = modified
        hashed = hashlib.sha256()
        count = 0
        try:
            connection.request("GET", path, headers=headers)
            response = connection.getresponse()
            check()
            if modified is not None and response.getheader("Last-Modified") != modified:
                raise ProtocolError()
            if response.status != 200 or (etag is not None and response.getheader("ETag") != etag):
                raise ProtocolError()
            _read_input_length(response, expected)
            if content_type is not None and (response.getheader("Content-Type") or "").split(";", 1)[0].strip().lower() != content_type:
                raise ProtocolError()
            while True:
                check()
                chunk = response.read(min(CHUNK_SIZE, expected - count + 1))
                check()
                if not chunk:
                    break
                count += len(chunk)
                if count > expected or destination.write(chunk) != len(chunk):
                    raise ProtocolError()
                if digest is not None:
                    hashed.update(chunk)
            if count != expected or (digest is not None and not hmac.compare_digest(hashed.hexdigest(), digest)):
                raise ProtocolError()
            response.close()
            return count
        except (http.client.HTTPException, OSError, ValueError):
            raise TransportError("Could not read direct storage input.") from None
        finally:
            connection.close()

    def _direct_put(self, lease: NativeLease, ticket: dict[str, Any], data: bytes) -> None:
        check = self._pin(lease)
        headers = ticket.get("headers", {})
        if type(headers) is not dict:
            raise ProtocolError()
        clean = {}
        for key, value in headers.items():
            if (not isinstance(key, str) or not re.fullmatch(r"[A-Za-z0-9!#$%&'*+.^_`|~-]+", key)
                    or key.lower() in ("authorization", "cookie", "proxy-authorization", "x-worker-lease", "host", "transfer-encoding")
                    or not isinstance(value, str) or any(ord(c) < 32 or ord(c) == 127 for c in value)
                    or (key.lower() == "content-length" and value != str(len(data)))
                    or any(existing.lower() == key.lower() for existing in clean)):
                raise ProtocolError()
            clean[key] = value
        conn, path = Client._storage(self, ticket.get("url"), TRANSFER_TIMEOUT)
        try:
            conn.putrequest("PUT", path, skip_accept_encoding=True)
            if not any(k.lower() == "content-length" for k in clean):
                conn.putheader("Content-Length", str(len(data)))
            for key, value in clean.items():
                conn.putheader(key, value)
            conn.endheaders()
            for offset in range(0, len(data), CHUNK_SIZE):
                check()
                conn.send(data[offset:offset + CHUNK_SIZE])
            response = conn.getresponse()
            check()
            if not 200 <= response.status < 300 and not (self.namespace == "media" and _conditional_create_conflict(response.status, clean)):
                raise ProtocolError()
            response.close()
        except (http.client.HTTPException, OSError, ValueError):
            raise TransportError("Could not upload to direct storage.") from None
        finally:
            conn.close()

    def _source_ticket(self, lease: NativeLease) -> dict[str, Any]:
        if self.namespace == "media":
            return self._json("GET", self._path(lease, "/input"), lease=lease)
        if self.namespace == "compression":
            ticket = self._json("POST", self._path(lease, "/direct"), {"action": "input"}, lease)
            if "lastModified" not in ticket and (not isinstance(ticket.get("etag"), str) or not ticket["etag"]):
                raise ProtocolError()
            return ticket
        raise ValidationError("AI input uses frame descriptors.")

    def download_input(self, lease: NativeLease, destination: Any, *, max_bytes: int) -> int:
        if type(max_bytes) is not int or max_bytes <= 0 or not hasattr(destination, "write"):
            raise ValidationError("A binary destination and positive input limit are required.")
        if self.namespace == "ai":
            frames = self.frames(lease, max_bytes=min(max_bytes, 8_912_896))
            if len(frames) != 1:
                raise ValidationError("Use frames() for multi-frame input.")
            if destination.write(frames[0]) != len(frames[0]):
                raise TransportError("Could not write worker input.")
            return len(frames[0])
        self._path(lease, "")
        size = lease.job.get("sizeBytes")
        if not isinstance(size, str) or not re.fullmatch(r"[1-9][0-9]{0,15}", size) or int(size) > max_bytes:
            raise ProtocolError()
        check = self._pin(lease)
        ticket = self._source_ticket(lease)
        check()
        return self._direct_get(lease, ticket, int(size), destination)

    def input(self, lease: NativeLease, *, max_bytes: int) -> tuple[bytes, str | None]:
        from io import BytesIO
        output = BytesIO()
        self.download_input(lease, output, max_bytes=max_bytes)
        return output.getvalue(), "image/webp" if self.namespace == "ai" else lease.job.get("mimeType")

    def frames(self, lease: NativeLease, *, max_bytes: int = 8_912_896, max_frames: int = 12) -> list[bytes]:
        from io import BytesIO
        if self.namespace != "ai" or type(max_bytes) is not int or not 0 < max_bytes <= 8_912_896 or type(max_frames) is not int or not 1 <= max_frames <= 12:
            raise ValidationError("Invalid AI frame limits.")
        self._validate_ai_claim(lease.job)
        check = self._pin(lease)
        response = self._json("GET", self._path(lease, "/input"), lease=lease)
        check()
        items = response.get("frames")
        if lease.job.get("task") != "face.analysis":
            max_frames = min(max_frames, 4)
        if response.keys() != {"frames"} or type(items) is not list or not 1 <= len(items) <= max_frames:
            raise ProtocolError()
        frames, total = [], 0
        for item in items:
            if (type(item) is not dict or item.keys() != {"url", "bytes", "sha256", "mimeType"}
                    or type(item["bytes"]) is not int or not 0 < item["bytes"] <= 2 * 1024 * 1024
                    or item["mimeType"] != "image/webp" or not isinstance(item["sha256"], str)
                    or not re.fullmatch(r"[0-9a-f]{64}", item["sha256"])):
                raise ProtocolError()
            total += item["bytes"]
            if total > max_bytes:
                raise ProtocolError()
            output = BytesIO()
            self._direct_get(lease, item, item["bytes"], output, digest=item["sha256"], content_type="image/webp")
            data = output.getvalue()
            if not _is_preview_webp(data):
                raise ProtocolError()
            frames.append(data)
        check()
        return frames

    def media_result(self, lease: NativeLease, webp: bytes) -> None:
        if self.namespace != "media" or not isinstance(webp, bytes) or not 0 < len(webp) <= 2 * 1024 * 1024 or not _is_preview_webp(webp):
            raise ValidationError("A bounded WebP result is required.")
        check = self._pin(lease)
        path = self._path(lease, "/result")
        declaration = {"bytes": len(webp), "digest": hashlib.sha256(webp).hexdigest()}
        ticket = self._json("POST", path, {"action": "sign", **declaration}, lease)
        check()
        self._direct_put(lease, ticket, webp)
        check()
        ack = {"action": "ack", **declaration}
        headers = {"Content-Type": "application/json"}
        status, data, _ = self._request("POST", path, body=_encode_json(ack), lease=lease,
                                        headers=headers, allow_readback=True)
        if status == 202:
            verified_etag, verified_modified = _verify_upload(self, _parse_json_object(data), declaration, check, TRANSFER_TIMEOUT)
            if verified_etag is not None:
                ack["verifiedEtag"] = verified_etag
            if verified_modified is not None:
                ack["verifiedLastModified"] = verified_modified
            status, data, _ = self._request("POST", path, body=_encode_json(ack), lease=lease, headers=headers)
        if status != 204 or data:
            raise ProtocolError()
        check()
        lease.expires_at = 0

    def compression_chunk(self, lease: NativeLease, chunk: bytes, offset: int, total: int) -> dict[str, Any]:
        if self.namespace != "compression" or not isinstance(chunk, bytes) or not chunk or len(chunk) > 16 * 1024 * 1024 or type(offset) is not int or type(total) is not int or offset < 0 or offset + len(chunk) > total:
            raise ValidationError("Invalid compression output chunk.")
        check = self._pin(lease)
        path = self._path(lease, "/direct")
        ticket = self._json("POST", path, {"action": "part", "offset": str(offset)}, lease)
        check()
        self._direct_put(lease, ticket, chunk)
        check()
        receipt = self._json("POST", path, {"action": "ack", "offset": str(offset)}, lease)
        check()
        if receipt.get("offset") != str(offset + len(chunk)):
            raise ProtocolError()
        return receipt

    def compression_verify(self, lease: NativeLease, destination: Any, *, max_bytes: int) -> int:
        if self.namespace != "compression" or type(max_bytes) is not int or max_bytes <= 0:
            raise ValidationError("Invalid verification limit.")
        check = self._pin(lease)
        ticket = self._json("POST", self._path(lease, "/direct"), {"action": "verify"}, lease)
        check()
        size, digest = ticket.get("sizeBytes"), ticket.get("sha256")
        if (not isinstance(size, str) or not re.fullmatch(r"[1-9][0-9]{0,15}", size) or int(size) > max_bytes
                or not isinstance(digest, str) or not re.fullmatch(r"[0-9a-f]{64}", digest)
                or not isinstance(ticket.get("etag"), str) or not ticket["etag"]):
            raise ProtocolError()
        return self._direct_get(lease, ticket, int(size), destination, digest=digest)

    def action(self, lease: NativeLease, action: str, payload: dict[str, Any] | None = None) -> dict[str, Any]:
        allowed = {"media": {"fail", "cancel", "retry"}, "compression": {"fail", "cancel", "retry", "skip", "complete"}, "ai": {"fail", "cancel", "retry", "complete"}}
        if action not in allowed[self.namespace]:
            raise ValidationError("Unsupported worker action.")
        if self.namespace == "ai" and action == "complete" and (
                type(payload) is not dict or payload.keys() != {"schemaVersion", "result"}
                or type(payload["schemaVersion"]) is not int or payload["schemaVersion"] != AI_SCHEMA_VERSION):
            raise ValidationError("Unsupported AI completion schema.")
        result = self._json("POST", self._path(lease, "/" + action), payload or {}, lease)
        lease.expires_at = 0
        return result

    def compression_declare(self, lease: NativeLease, size_bytes: int, mime_type: str, sha256: str) -> dict[str, Any]:
        if self.namespace != "compression" or type(size_bytes) is not int or size_bytes <= 0 or not isinstance(sha256, str) or not re.fullmatch(r"[a-f0-9]{64}", sha256):
            raise ValidationError("Invalid compression output declaration.")
        return self._json("POST", self._path(lease, "/output"), {"sizeBytes": str(size_bytes), "mimeType": mime_type, "sha256": sha256}, lease)

    def taxonomy(self) -> dict[str, Any]:
        if self.namespace != "ai":
            raise ValidationError("Taxonomy is only available for AI workers.")
        return self._json("GET", "/taxonomy")
