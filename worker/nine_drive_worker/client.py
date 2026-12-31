"""Bounded HTTP transport; session and lease secrets never enter plugin data."""

import hashlib
import hmac
from dataclasses import dataclass, field
from datetime import datetime
from http.client import HTTPException
import json
import os
import re
import socket
from threading import Condition, Event, Lock, Thread
import time
from urllib.error import HTTPError, URLError
from urllib.parse import parse_qs, urlsplit
from urllib.request import HTTPRedirectHandler, ProxyHandler, Request, build_opener

from . import Job
from . import PluginError
from .host_budget import LeaseLost
from .profiles import AI_SCHEMA_VERSION, MODEL_PART, PINNED_TASKS, approved_profiles, frame_limit, job_profile
from .resources import ResourceReporter

TASKS = ("image.classification", "image.embedding", "face.analysis", "image.object_detection", "image.ocr", "image.caption")
RENDITIONS = ("preview-384", "preview-1536")
TOKEN = re.compile(r"[a-zA-Z0-9_.~+/-]{1,1024}={0,2}")
ID = re.compile(r"[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}")
MAX_JSON = 64 * 1024
MAX_COMPLETION_BYTES = 256 * 1024
MAX_IMAGE = 2 * 1024 * 1024
MAX_FRAME_COUNT = 12
MAX_FRAME_BYTES = 8_912_896  # 8.5 MiB decoded WebP payloads combined.
MAX_FRAME_FETCH_CONCURRENCY = 3
_FRAME_FETCH_CONDITION = Condition()
_FRAME_FETCH_ACTIVE = 0
_FRAME_WAIT_SECONDS = 0.05


def encode_json(payload):
    return json.dumps(payload, ensure_ascii=True, allow_nan=False, separators=(',', ':')).encode('ascii')


def completion_envelope(result):
    return {"schemaVersion": AI_SCHEMA_VERSION, "result": result}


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


class StorageError(WorkerError):
    """Direct storage failure, distinct from coordinator API/lease responses."""

    def __init__(self, status=None, *, transient=False, generation=False):
        self.status = status
        self.transient = transient
        self.generation = generation
        message = "Could not read storage frames." if status is None else f"Storage returned HTTP {status}."
        super().__init__(message)


class StorageUnavailable(StorageError):
    def __init__(self, status=None):
        super().__init__(status, transient=True)


class StorageGenerationError(StorageError):
    def __init__(self, status=None):
        super().__init__(status, generation=True)


def _storage_error(status):
    if status in (401, 403, 404, 409, 412):
        return StorageGenerationError(status)
    if status in (408, 425, 429) or 500 <= status < 600:
        return StorageUnavailable(status)
    return StorageError(status)


class InvalidPreview(WorkerError):
    def __init__(self):
        super().__init__("Invalid WebP preview from the worker API.")


class _FrameBatchStopped(Exception):
    pass


def _frame_remaining(deadline):
    if deadline is None:
        return None
    value = deadline() if callable(deadline) else deadline
    return None if value is None else value - time.monotonic()


def _check_frame_control(deadline, cancelled):
    if cancelled is not None and cancelled():
        raise LeaseLost()
    remaining = _frame_remaining(deadline)
    if remaining is not None and remaining <= 0:
        raise LeaseLost()
    return remaining


def _wake_frame_slots():
    with _FRAME_FETCH_CONDITION:
        _FRAME_FETCH_CONDITION.notify_all()


def _acquire_frame_slot(stop, deadline, cancelled):
    global _FRAME_FETCH_ACTIVE
    with _FRAME_FETCH_CONDITION:
        while True:
            if stop.is_set():
                raise _FrameBatchStopped()
            _check_frame_control(deadline, cancelled)
            if _FRAME_FETCH_ACTIVE < MAX_FRAME_FETCH_CONCURRENCY:
                _FRAME_FETCH_ACTIVE += 1
                return
            _FRAME_FETCH_CONDITION.wait(timeout=_FRAME_WAIT_SECONDS)


def _release_frame_slot():
    global _FRAME_FETCH_ACTIVE
    with _FRAME_FETCH_CONDITION:
        _FRAME_FETCH_ACTIVE -= 1
        _FRAME_FETCH_CONDITION.notify_all()


def _abort_response(response):
    try:
        fp = getattr(response, 'fp', None)
        raw = getattr(fp, 'raw', None)
        sock = getattr(raw, '_sock', None)
        if sock is not None:
            try:
                sock.shutdown(socket.SHUT_RDWR)
            except OSError:
                pass
    except Exception:
        pass
    try:
        response.close()
    except Exception:
        pass


def _read_frames(response, max_frames=MAX_FRAME_COUNT, api_url=None, deadline=None, cancelled=None):
    if type(max_frames) is not int or not 1 <= max_frames <= MAX_FRAME_COUNT:
        raise InvalidPreview
    if response.headers.get_content_type() != 'application/json':
        raise InvalidPreview
    raw = response.read(MAX_JSON + 1)
    try:
        if len(raw) > MAX_JSON:
            raise InvalidPreview
        doc = json.loads(raw)
        if type(doc) is not dict or doc.keys() != {'frames'} or type(doc['frames']) is not list or not 1 <= len(doc['frames']) <= max_frames:
            raise InvalidPreview
        items = []
        remaining = MAX_FRAME_BYTES
        for item in doc['frames']:
            if type(item) is not dict or item.keys() != {'url', 'bytes', 'sha256', 'mimeType'}:
                raise InvalidPreview
            url, size, digest = item['url'], item['bytes'], item['sha256']
            if type(url) is not str or len(url) > 8192 or type(size) is not int or not 0 < size <= MAX_IMAGE or item['mimeType'] != 'image/webp' or type(digest) is not str or not re.fullmatch(r'[0-9a-f]{64}', digest):
                raise InvalidPreview
            parsed = urlsplit(url)
            if parsed.scheme != 'https' or not parsed.hostname or parsed.username or parsed.password or parsed.fragment or (api_url and parsed.hostname == urlsplit(api_url).hostname):
                raise InvalidPreview
            if len(parse_qs(parsed.query).get('X-Amz-Signature', [])) != 1:
                raise InvalidPreview
            remaining -= size
            if remaining < 0:
                raise InvalidPreview
            items.append((url, size, digest))
    except (ValueError, RecursionError):
        raise InvalidPreview from None
    _check_frame_control(deadline, cancelled)
    if len(items) == 1:
        worker_count = 1
    else:
        worker_count = min(MAX_FRAME_FETCH_CONCURRENCY, len(items))
    results = [None] * len(items)
    state_lock = Lock()
    stop = Event()
    done = Event()
    failure = []
    active_responses = {}
    next_item = [0]
    opener = build_opener(ProxyHandler({}), NoRedirect())

    def record_failure(error):
        with state_lock:
            if failure:
                return
            failure.append(error)
            stop.set()
            responses = list(active_responses.values())
        _wake_frame_slots()
        for active in responses:
            _abort_response(active)

    def worker():
        while True:
            if stop.is_set():
                return
            with state_lock:
                if stop.is_set() or next_item[0] >= len(items):
                    return
                index = next_item[0]
                next_item[0] += 1
            url, size, digest = items[index]
            try:
                _acquire_frame_slot(stop, deadline, cancelled)
                try:
                    if stop.is_set():
                        raise _FrameBatchStopped()
                    remaining = _check_frame_control(deadline, cancelled)
                    timeout = 105 if remaining is None else min(105, max(0.001, remaining))
                    with opener.open(Request(url, headers={'Accept': 'image/webp'}, method='GET'), timeout=timeout) as artifact:
                        with state_lock:
                            if stop.is_set():
                                raise _FrameBatchStopped()
                            active_responses[id(artifact)] = artifact
                        try:
                            if artifact.headers.get_content_type() != 'image/webp':
                                raise InvalidPreview
                            data = artifact.read(size + 1)
                        finally:
                            with state_lock:
                                active_responses.pop(id(artifact), None)
                    if stop.is_set():
                        raise _FrameBatchStopped()
                    _check_frame_control(deadline, cancelled)
                    if (len(data) != size or not hmac.compare_digest(hashlib.sha256(data).hexdigest(), digest)
                            or data[:4] != b'RIFF' or data[8:12] != b'WEBP'):
                        raise InvalidPreview
                    results[index] = data
                finally:
                    _release_frame_slot()
            except _FrameBatchStopped:
                return
            except LeaseLost as error:
                record_failure(error)
                return
            except InvalidPreview as error:
                record_failure(error)
                return
            except StorageError as error:
                record_failure(error)
                return
            except HTTPError as error:
                status = error.code
                error.close()
                if stop.is_set():
                    return
                record_failure(_storage_error(status))
                return
            except (URLError, HTTPException, OSError, ValueError):
                if stop.is_set():
                    return
                try:
                    _check_frame_control(deadline, cancelled)
                except LeaseLost as error:
                    record_failure(error)
                    return
                record_failure(StorageUnavailable())
                return

    def watcher():
        while not done.wait(_FRAME_WAIT_SECONDS):
            if stop.is_set():
                return
            try:
                _check_frame_control(deadline, cancelled)
            except LeaseLost as error:
                record_failure(error)
                return

    watcher_thread = None
    if deadline is not None or cancelled is not None:
        watcher_thread = Thread(target=watcher, name='frame-fetch-watch', daemon=True)
        watcher_thread.start()
    threads = [Thread(target=worker, name=f'frame-fetch-{index}', daemon=True) for index in range(worker_count)]
    for thread in threads:
        thread.start()
    try:
        while True:
            alive = [thread for thread in threads if thread.is_alive()]
            if not alive:
                break
            if failure:
                grace_deadline = time.monotonic() + 1.0
                for thread in threads:
                    if thread.is_alive():
                        thread.join(timeout=max(0.0, grace_deadline - time.monotonic()))
                break
            alive[0].join(timeout=_FRAME_WAIT_SECONDS)
    finally:
        done.set()
        if watcher_thread is not None:
            watcher_thread.join(timeout=1)
    if failure:
        raise failure[0]
    if any(result is None for result in results):
        raise StorageUnavailable()
    return results


def matches(pattern, value):
    return isinstance(value, str) and pattern.fullmatch(value) is not None


_NODE_ID = re.compile(r"[a-z][a-z0-9_]{0,35}")


def _parse_taxonomy(doc):
    """Validate one taxonomy document from GET /taxonomy.

    Mirrors the server's structural contract (types.ts) closely enough for a
    plugin to map model output onto master labels: literal caps, unique IDs,
    at most one terminal root with no children, every concrete root lists its
    ``other_<id>`` escape child, and the worst-case node budget fits. Anything
    else is a protocol error — never cache a half-valid catalogue."""
    def fail():
        raise ProtocolError

    if type(doc) is not dict or doc.keys() != {"version", "maxRoots", "maxChildrenPerRoot", "maxNodesPerImage", "roots"}:
        fail()
    version, max_roots = doc["version"], doc["maxRoots"]
    max_children, max_nodes, roots = doc["maxChildrenPerRoot"], doc["maxNodesPerImage"], doc["roots"]
    if (type(version) is not int or not 1 <= version <= 1_000_000
            or max_roots != 12 or type(max_roots) is not int
            or max_children != 4 or type(max_children) is not int
            or max_nodes != 64 or type(max_nodes) is not int
            or type(roots) is not list or not 1 <= len(roots) <= 12):
        fail()
    root_ids, terminals, clean_roots = set(), 0, []
    for root in roots:
        if type(root) is not dict or not set(root) <= {"id", "label", "requiresChild", "terminal", "children"} \
                or not {"id", "label", "requiresChild", "children"} <= set(root):
            fail()
        rid, label = root["id"], root["label"]
        requires, children = root["requiresChild"], root["children"]
        terminal = root.get("terminal", False)
        if (not isinstance(rid, str) or not _NODE_ID.fullmatch(rid) or rid in root_ids
                or type(label) is not str or not 1 <= len(label.strip()) <= 80 or label != label.strip()
                or type(requires) is not bool or type(terminal) is not bool
                or type(children) is not list or len(children) > 32):
            fail()
        root_ids.add(rid)
        child_ids, clean_children = set(), []
        for child in children:
            if type(child) is not dict or child.keys() != {"id", "label"}:
                fail()
            cid, clabel = child["id"], child["label"]
            if (not isinstance(cid, str) or not _NODE_ID.fullmatch(cid) or cid in child_ids
                    or type(clabel) is not str or not 1 <= len(clabel.strip()) <= 80 or clabel != clabel.strip()):
                fail()
            child_ids.add(cid)
            clean_children.append({"id": cid, "label": clabel})
        if terminal:
            terminals += 1
            if terminals > 1 or clean_children or requires:
                fail()
        else:
            if not clean_children or f"other_{rid}" not in child_ids:
                fail()
        clean = {"id": rid, "label": label, "requiresChild": requires, "children": clean_children}
        if terminal:
            clean["terminal"] = True
        clean_roots.append(clean)
    concrete = len(clean_roots) - terminals
    if len(clean_roots) + concrete * max_children > max_nodes:
        fail()
    return {"version": version, "maxRoots": max_roots, "maxChildrenPerRoot": max_children,
            "maxNodesPerImage": max_nodes, "roots": clean_roots}


def taxonomy_root_labels(doc):
    return [root["label"] for root in doc["roots"]]


@dataclass(frozen=True, slots=True, order=True)
class Grant:
    task: str
    model_id: str
    model_revision: str

    def payload(self):
        return {"task": self.task, "modelId": self.model_id, "modelRevision": self.model_revision}

    @property
    def key(self):
        return self.task, self.model_id, self.model_revision


def grant_profile(grant):
    if grant.task not in PINNED_TASKS:
        return None
    try:
        profile = approved_profiles().get(grant.key)
    except ValueError as error:
        raise WorkerError(str(error)) from None
    if profile is None:
        raise WorkerError('Pinned grant requires an exact approved AI profile.')
    return profile


def parse_grants(raw):
    try:
        entries = json.loads(raw)
        if type(entries) is not list or not 1 <= len(entries) <= 32:
            raise ValueError
        grants = set()
        for item in entries:
            if (type(item) is not dict or item.keys() != {"task", "modelId", "modelRevision"}
                    or item["task"] not in TASKS or not matches(MODEL_PART, item["modelId"])
                    or not matches(MODEL_PART, item["modelRevision"])):
                raise ValueError
            grant = Grant(item["task"], item["modelId"], item["modelRevision"])
            grant_profile(grant)
            grants.add(grant)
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
                    or "//" in parts.path or not parts.path.rstrip('/').endswith('/worker/v2/ai')):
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
        self._profiles = {grant: grant_profile(grant) for grant in config.grants}
        self._session = None
        self._session_lock = Lock()
        self._taxonomy_lock = Lock()
        self._taxonomy_current = None
        self._taxonomies = {}
        self._resources = ResourceReporter()

    def _request(self, method, path, *, payload=None, bearer=None, lease=None, timeout=10,
                 image=False, max_frames=MAX_FRAME_COUNT, frame_deadline=None, frame_cancelled=None):
        headers = {"X-AI-Schema-Version": str(AI_SCHEMA_VERSION), "Accept": "application/json"}
        if bearer is not None:
            headers["Authorization"] = "Bearer " + bearer
        if lease is not None:
            headers["X-Worker-Lease"] = lease.token
        body = None
        if payload is not None:
            body = encode_json(payload)
            headers["Content-Type"] = "application/json"
        request = Request(self.config.url + path, body, headers, method=method)
        # No environment proxies or redirects; HTTPS uses the OS trust store.
        opener = build_opener(ProxyHandler({}), NoRedirect())
        try:
            with opener.open(request, timeout=timeout) as response:
                if image:
                    return _read_frames(response, max_frames=max_frames, api_url=self.config.url,
                                        deadline=frame_deadline, cancelled=frame_cancelled)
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
            "enrollmentToken": enrollment_token, "protocolVersion": 2, "aiSchemaVersion": AI_SCHEMA_VERSION,
            "grants": self.config.grant_payload,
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
        resources = self._resources.sample()
        capabilities = {"resources": resources} if resources else {}
        payload = {"protocolVersion": 2, "aiSchemaVersion": AI_SCHEMA_VERSION, "capabilities": capabilities}
        if self._authorized("POST", "/heartbeat", payload=payload).get("status") != "active":
            raise ProtocolError

    def taxonomy(self, refresh=False):
        """Current classification taxonomy document (worker-readable catalogue).

        Cached per process; completions are validated against the version
        pinned on each claimed job, so a newer catalogue never reinterprets a
        queued or leased job. Pass ``refresh=True`` to re-read the current
        version after a claim pins a newer one."""
        with self._taxonomy_lock:
            if self._taxonomy_current is not None and not refresh:
                return self._taxonomy_current
            doc = _parse_taxonomy(self._authorized("GET", "/taxonomy").get("taxonomy"))
            self._taxonomy_current = doc
            self._taxonomies[doc["version"]] = doc
            return doc

    def taxonomy_for(self, version):
        """Return a cached catalogue for ``version`` or refresh the current one.

        The worker API exposes only the current catalogue; an older version
        pinned on a queued job cannot be fetched here. In that case return
        ``None`` and let the server remain the final validation authority."""
        with self._taxonomy_lock:
            doc = self._taxonomies.get(version)
        if doc is not None:
            return doc
        current = self.taxonomy(refresh=True)
        return current if current["version"] == version else None

    def claim(self, wait_seconds):
        response = self._authorized("POST", "/claim", payload={"waitSeconds": wait_seconds},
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
        # taxonomyVersion is present only for classification and pins the
        # catalogue version the completion must be validated against.
        taxonomy_version = raw.get("taxonomyVersion")
        if grant.task == "image.classification":
            if type(taxonomy_version) is not int or taxonomy_version < 1:
                raise ProtocolError
        elif taxonomy_version is not None:
            raise ProtocolError
        if (not matches(ID, job_id) or not matches(TOKEN, token) or grant not in self.config.grants
                or type(raw.get("schemaVersion")) is not int or raw["schemaVersion"] != AI_SCHEMA_VERSION
                or type(attempt) is not int or attempt < 1 or not isinstance(input_info, dict)
                or input_info.get("type") != "image" or input_info.get("rendition") not in RENDITIONS
                or input_info.get("mimeType") != "image/webp"):
            raise ProtocolError
        profile = self._profiles[grant]
        if profile is None:
            if 'profileDigest' in raw:
                raise ProtocolError
        elif input_info['rendition'] != profile.rendition or raw.get('profileDigest') != profile.digest:
            raise ProtocolError
        job = Job(job_id, grant.task, AI_SCHEMA_VERSION, grant.model_id, grant.model_revision, attempt,
                  input_info["rendition"], "image/webp", taxonomy_version, _profile=profile)
        return Lease(job, token, deadline(raw.get("leaseExpiresAt")))

    def _job_request(self, action, lease, *, method="POST", **kwargs):
        return self._authorized(method, f"/jobs/{lease.job.id}/{action}", lease=lease, **kwargs)

    def frames(self, lease, *, deadline=None, cancelled=None) -> list[bytes]:
        try:
            max_frames = frame_limit(job_profile(lease.job, lease.job.task))
        except PluginError:
            raise InvalidPreview from None
        deadline = lease.expires if deadline is None else deadline
        for attempt in range(2):
            _check_frame_control(deadline, cancelled)
            remaining = _frame_remaining(deadline)
            timeout = 105 if remaining is None else min(105, max(0.001, remaining))
            try:
                return self._job_request("input", lease, method="GET", image=True, timeout=timeout,
                                         max_frames=max_frames, frame_deadline=deadline,
                                         frame_cancelled=cancelled)
            except StorageGenerationError:
                if attempt == 1:
                    raise
                _check_frame_control(deadline, cancelled)
        raise ProtocolError()

    def renew(self, lease):
        return deadline(self._job_request("renew", lease).get("leaseExpiresAt"))

    def complete(self, lease, result):
        if self._job_request("complete", lease, payload=completion_envelope(result)).get("status") != "completed":
            raise ProtocolError

    def fail(self, lease, code, retryable):
        if self._job_request("fail", lease, payload={"code": code, "retryable": retryable}).get("status") not in ("queued", "failed", "cancelled"):
            raise ProtocolError

    def release(self, lease):
        if self._job_request("cancel", lease, payload={}).get("status") not in ("queued", "failed", "cancelled"):
            raise ProtocolError

    def retry(self, lease):
        if self._job_request("retry", lease, payload={}).get("status") not in ("queued", "failed", "cancelled"):
            raise ProtocolError
