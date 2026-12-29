"""Native v2 media, compression and AI transports.

These APIs deliberately expose the different namespace protocols rather than
pretending their claims, inputs or result formats are interchangeable.
"""
from __future__ import annotations

import http.client
import re
import time
from dataclasses import dataclass, field
from typing import Any, Callable
from urllib.parse import quote, urlsplit

from .client import (API_TIMEOUT, CHUNK_SIZE, MAX_ERROR_BYTES, MAX_JSON_BYTES,
    TRANSFER_TIMEOUT, ApiError, Config, LeaseLost, ProtocolError, TransportError,
    ValidationError, _encode_json, _extract_code, _is_secret, _parse_json_object,
    _read_bounded, _normalize_url)

MEDIA_TASKS = ("image.thumbnail", "video.thumbnail")
COMPRESSION_TASKS = ("image.compress", "video.compress")
AI_TASKS = ("image.ocr", "image.caption", "image.classification", "image.object_detection", "image.embedding", "face.analysis")
AI_SCHEMA_VERSION = 4
_PINNED_AI_TASKS = ("face.analysis", "image.embedding")
_MODEL_PART = re.compile(r"[a-zA-Z0-9][a-zA-Z0-9._/-]{0,95}")
_PROFILE_DIGEST = re.compile(r"[0-9a-f]{64}")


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
                 timeout: float = API_TIMEOUT, limit: int = MAX_JSON_BYTES) -> tuple[int, bytes, dict[str, str]]:
        request_headers = {"Authorization": "Bearer " + self.config.token, "Connection": "close", "Accept-Encoding": "identity"}
        if lease is not None:
            self._path(lease, "")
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
        if status not in (200, 201, 204):
            raise ApiError(status, _extract_code(data))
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

    def claim(self, wait_seconds: int = 0) -> NativeLease | None:
        if type(wait_seconds) is not int or not 0 <= wait_seconds <= 20 or (self.namespace != "ai" and wait_seconds):
            raise ValidationError("Invalid claim wait.")
        started = time.monotonic()
        response = self._json("POST", "/claim", {"waitSeconds": wait_seconds} if self.namespace == "ai" else {}, timeout=API_TIMEOUT + wait_seconds)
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

    def _input_path(self, lease: NativeLease) -> str:
        path = self._path(lease, "/input")
        if self.namespace == "ai":
            self._validate_ai_claim(lease.job)
        return path

    def input(self, lease: NativeLease, *, max_bytes: int) -> tuple[bytes, str | None]:
        """Read a bounded input. For large sources use ``download_input``."""
        if type(max_bytes) is not int or max_bytes <= 0:
            raise ValidationError("A positive input limit is required.")
        path = self._input_path(lease)
        _, data, headers = self._request("GET", path, lease=lease, timeout=TRANSFER_TIMEOUT, limit=max_bytes)
        if headers.get("content-encoding", "identity").lower() not in ("", "identity"):
            raise ProtocolError()
        return data, headers.get("content-type")

    def download_input(self, lease: NativeLease, destination: Any, *, max_bytes: int) -> int:
        """Stream input to a binary file; caller must discard it on failure."""
        if type(max_bytes) is not int or max_bytes <= 0 or not hasattr(destination, "write"):
            raise ValidationError("A binary destination and positive input limit are required.")
        path = self._input_path(lease)
        conn = self._connection(TRANSFER_TIMEOUT)
        try:
            conn.request("GET", urlsplit(self.config.url).path + path, headers={**({"X-AI-Schema-Version": str(AI_SCHEMA_VERSION)} if self.namespace == "ai" else {}), "Authorization": "Bearer " + self.config.token, "X-Worker-Lease": lease.token, "Accept-Encoding": "identity", "Connection": "close"})
            response = conn.getresponse()
            if response.status != 200:
                raise ApiError(response.status, _extract_code(_read_bounded(response, MAX_ERROR_BYTES)))
            if response.getheader("Content-Encoding", "identity").lower() not in ("", "identity"):
                raise ProtocolError()
            declared = response.getheader("Content-Length")
            if declared is not None and (not declared.isascii() or not declared.isdecimal() or int(declared) > max_bytes):
                raise ProtocolError()
            count = 0
            while True:
                chunk = response.read(min(CHUNK_SIZE, max_bytes - count + 1))
                if not chunk:
                    break
                count += len(chunk)
                if count > max_bytes:
                    raise ProtocolError()
                if destination.write(chunk) != len(chunk):
                    raise TransportError("Could not write worker input.")
            if declared is not None and count != int(declared):
                raise ProtocolError()
            return count
        except (http.client.HTTPException, OSError, ValueError):
            raise TransportError("Could not transfer worker input.") from None
        finally:
            conn.close()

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

    def media_result(self, lease: NativeLease, webp: bytes) -> None:
        if self.namespace != "media" or not isinstance(webp, bytes) or not 0 < len(webp) <= 2_097_152:
            raise ValidationError("A WebP result is required.")
        self._request("PUT", self._path(lease, "/result"), body=webp, lease=lease, headers={"Content-Type": "image/webp"}, timeout=TRANSFER_TIMEOUT)
        lease.expires_at = 0

    def compression_declare(self, lease: NativeLease, size_bytes: int, mime_type: str, sha256: str) -> dict[str, Any]:
        if self.namespace != "compression" or type(size_bytes) is not int or size_bytes <= 0 or not isinstance(sha256, str) or not re.fullmatch(r"[a-f0-9]{64}", sha256):
            raise ValidationError("Invalid compression output declaration.")
        return self._json("POST", self._path(lease, "/output"), {"sizeBytes": str(size_bytes), "mimeType": mime_type, "sha256": sha256}, lease)

    def compression_chunk(self, lease: NativeLease, chunk: bytes, offset: int, total: int) -> dict[str, Any]:
        if self.namespace != "compression" or not isinstance(chunk, bytes) or not chunk or len(chunk) > 16 * 1024 * 1024 or type(offset) is not int or type(total) is not int or offset < 0 or offset + len(chunk) > total:
            raise ValidationError("Invalid compression output chunk.")
        _, data, _ = self._request("PUT", self._path(lease, "/output"), body=chunk, lease=lease, headers={"Content-Type": "application/octet-stream", "Content-Range": f"bytes {offset}-{offset + len(chunk) - 1}/{total}"}, timeout=TRANSFER_TIMEOUT)
        return _parse_json_object(data)

    def taxonomy(self) -> dict[str, Any]:
        if self.namespace != "ai":
            raise ValidationError("Taxonomy is only available for AI workers.")
        return self._json("GET", "/taxonomy")
