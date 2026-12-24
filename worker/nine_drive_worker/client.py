"""Bounded HTTP transport; session and lease secrets never enter plugin data."""

from dataclasses import dataclass, field
from datetime import datetime
from http.client import HTTPException
import json
import os
import re
from threading import Lock
import time
from urllib.error import HTTPError, URLError
from urllib.parse import urlsplit
from urllib.request import HTTPRedirectHandler, ProxyHandler, Request, build_opener

from . import Job

TASKS = ("image.classification", "image.embedding", "face.analysis", "image.object_detection", "image.ocr", "image.caption")
RENDITIONS = ("preview-384", "preview-1536")
MODEL = re.compile(r"[a-zA-Z0-9][a-zA-Z0-9._/-]{0,95}")
TOKEN = re.compile(r"[a-zA-Z0-9_.~+/-]{1,1024}={0,2}")
ID = re.compile(r"[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}")
MAX_JSON = 64 * 1024
MAX_IMAGE = 2 * 1024 * 1024


class WorkerError(Exception):
    """Only instantiated with safe, static diagnostic messages."""


class TransportError(WorkerError):
    pass


class ProtocolError(WorkerError):
    def __init__(self):
        super().__init__("Invalid response from the worker API.")


class ApiError(WorkerError):
    def __init__(self, status):
        self.status = status
        super().__init__(f"Worker API returned HTTP {status}.")

    @property
    def transient(self):
        return self.status in (408, 429) or 500 <= self.status < 600


class InvalidPreview(WorkerError):
    def __init__(self):
        super().__init__("Invalid WebP preview from the worker API.")


def matches(pattern, value):
    return isinstance(value, str) and pattern.fullmatch(value) is not None


@dataclass(frozen=True, slots=True, order=True)
class Grant:
    task: str
    model_id: str
    model_revision: str

    def payload(self):
        return {"task": self.task, "modelId": self.model_id, "modelRevision": self.model_revision}


def parse_grants(raw):
    try:
        entries = json.loads(raw)
        if type(entries) is not list or not 1 <= len(entries) <= 32:
            raise ValueError
        grants = set()
        for item in entries:
            if (type(item) is not dict or item.keys() != {"task", "modelId", "modelRevision"}
                    or item["task"] not in TASKS or not matches(MODEL, item["modelId"])
                    or not matches(MODEL, item["modelRevision"])):
                raise ValueError
            grants.add(Grant(item["task"], item["modelId"], item["modelRevision"]))
        if len(grants) != len(entries):
            raise ValueError
        return tuple(sorted(grants))
    except (ValueError, RecursionError):
        raise WorkerError("Set NINE_DRIVE_GRANTS to a JSON array of 1–32 distinct task/model/revision grants.") from None


@dataclass(frozen=True, slots=True)
class Config:
    url: str
    grants: tuple[Grant, ...]

    @property
    def grant_payload(self):
        return [grant.payload() for grant in self.grants]

    @classmethod
    def from_env(cls):
        url = os.environ.get("NINE_DRIVE_WORKER_URL", "")
        try:
            if any(not 33 <= ord(c) <= 126 for c in url) or any(c in url for c in "\\?#"):
                raise ValueError
            parts = urlsplit(url)
            if (parts.scheme not in ("https", "http") or not parts.hostname
                    or parts.username is not None or "%" in parts.netloc
                    or parts.port == 0 or not re.fullmatch(r"/[a-zA-Z0-9_/-]+", parts.path)
                    or "//" in parts.path):
                raise ValueError
        except ValueError:
            raise WorkerError("Invalid NINE_DRIVE_WORKER_URL.") from None
        if parts.scheme == "http" and os.environ.get("NINE_DRIVE_ALLOW_HTTP") != "1":
            raise WorkerError("HTTPS is required (HTTP opt-in is for isolated tests only).")
        return cls(parts._replace(netloc=parts.netloc.lower(), path=parts.path.rstrip("/")).geturl(),
                   parse_grants(os.environ.get("NINE_DRIVE_GRANTS", "")))


def deadline(value):
    try:
        date = datetime.fromisoformat(value.replace("Z", "+00:00"))
        if date.tzinfo is None:
            raise ValueError
        return time.monotonic() + (date.timestamp() - time.time())
    except (AttributeError, TypeError, ValueError, OSError, OverflowError):
        raise ProtocolError from None


@dataclass(frozen=True, slots=True)
class Credential:
    worker_id: str
    secret: str = field(repr=False)


@dataclass(frozen=True, slots=True)
class Lease:
    job: Job
    token: str = field(repr=False)
    expires: float


@dataclass(frozen=True, slots=True)
class Session:
    token: str = field(repr=False)
    expires: float


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


class Client:
    def __init__(self, config, credential=None):
        self.config = config
        self.credential = credential
        self._session = None
        self._session_lock = Lock()

    def _request(self, method, path, *, payload=None, bearer=None, lease=None, timeout=10, image=False):
        headers = {"Accept": "image/webp" if image else "application/json"}
        if bearer is not None:
            headers["Authorization"] = "Bearer " + bearer
        if lease is not None:
            headers["X-Lease-Token"] = lease.token
        body = None
        if payload is not None:
            body = json.dumps(payload, ensure_ascii=True, allow_nan=False).encode("ascii")
            headers["Content-Type"] = "application/json"
        request = Request(self.config.url + path, body, headers, method=method)
        # No environment proxies or redirects; HTTPS uses the OS trust store.
        opener = build_opener(ProxyHandler({}), NoRedirect())
        try:
            with opener.open(request, timeout=timeout) as response:
                if image:
                    if response.headers.get_content_type() != "image/webp":
                        raise InvalidPreview
                    data = response.read(MAX_IMAGE + 1)
                    if len(data) > MAX_IMAGE or data[:4] != b"RIFF" or data[8:12] != b"WEBP":
                        raise InvalidPreview
                    return data
                data = response.read(MAX_JSON + 1)
        except HTTPError as error:
            error.close()
            raise ApiError(error.code) from None
        except (URLError, HTTPException, OSError, ValueError):
            raise TransportError("Could not reach the worker API.") from None
        try:
            if len(data) > MAX_JSON:
                raise ValueError
            result = json.loads(data)
            if not isinstance(result, dict):
                raise ValueError
            return result
        except (ValueError, RecursionError):
            raise ProtocolError from None

    def register(self, enrollment_token):
        if not matches(TOKEN, enrollment_token):
            raise WorkerError("Invalid enrollment token on stdin.")
        response = self._request("POST", "/register", payload={
            "enrollmentToken": enrollment_token, "protocolVersion": 1, "grants": self.config.grant_payload,
        })
        worker_id, credential = response.get("workerId"), response.get("credential")
        if not matches(ID, worker_id) or not matches(TOKEN, credential):
            raise ProtocolError
        return Credential(worker_id, credential)

    def _get_session(self, rejected=None):
        with self._session_lock:
            if (self._session is None or self._session is rejected
                    or self._session.expires <= time.monotonic() + 60):
                response = self._request("POST", "/session", bearer=self.credential.secret)
                token = response.get("accessToken")
                expires = deadline(response.get("expiresAt"))
                if (response.get("workerId") != self.credential.worker_id or not matches(TOKEN, token)
                        or expires <= time.monotonic()):
                    raise ProtocolError
                self._session = Session(token, expires)
            return self._session

    def _authorized(self, method, path, **kwargs):
        session = self._get_session()
        try:
            return self._request(method, path, bearer=session.token, **kwargs)
        except ApiError as error:
            if error.status != 401:
                raise
        session = self._get_session(rejected=session)
        return self._request(method, path, bearer=session.token, **kwargs)

    def heartbeat(self):
        if self._authorized("POST", "/heartbeat").get("status") != "active":
            raise ProtocolError

    def claim(self, wait_seconds):
        response = self._authorized("POST", "/jobs/claim", payload={"waitSeconds": wait_seconds},
                                    timeout=wait_seconds + 10)
        if "job" not in response:
            raise ProtocolError
        raw = response["job"]
        if raw is None:
            return None
        if not isinstance(raw, dict):
            raise ProtocolError
        job_id, token = raw.get("id"), raw.get("leaseToken")
        attempt, input_info = raw.get("attempt"), raw.get("input")
        grant = Grant(raw.get("task"), raw.get("modelId"), raw.get("modelRevision"))
        if (not matches(ID, job_id) or not matches(TOKEN, token) or grant not in self.config.grants
                or type(raw.get("schemaVersion")) is not int or raw["schemaVersion"] != 1
                or type(attempt) is not int or attempt < 1 or not isinstance(input_info, dict)
                or input_info.get("type") != "image" or input_info.get("rendition") not in RENDITIONS
                or input_info.get("mimeType") != "image/webp"):
            raise ProtocolError
        job = Job(job_id, grant.task, 1, grant.model_id, grant.model_revision, attempt,
                  input_info["rendition"], "image/webp")
        return Lease(job, token, deadline(raw.get("leaseExpiresAt")))

    def _job_request(self, action, lease, *, method="POST", **kwargs):
        return self._authorized(method, f"/jobs/{lease.job.id}/{action}", lease=lease, **kwargs)

    def preview(self, lease):
        return self._job_request("input", lease, method="GET", image=True, timeout=30)

    def renew(self, lease):
        return deadline(self._job_request("renew", lease).get("leaseExpiresAt"))

    def complete(self, lease, result):
        if self._job_request("complete", lease, payload={"schemaVersion": 1, "result": result}).get("status") != "completed":
            raise ProtocolError

    def fail(self, lease, code, retryable):
        if self._job_request("fail", lease, payload={"code": code, "retryable": retryable}).get("status") not in ("queued", "failed", "cancelled"):
            raise ProtocolError

    def release(self, lease):
        if self._job_request("release", lease).get("status") not in ("queued", "failed", "cancelled"):
            raise ProtocolError
