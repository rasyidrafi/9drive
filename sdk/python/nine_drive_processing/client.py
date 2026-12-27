"""HTTP client for the 9Drive `/worker/v2/processing` protocol."""

from __future__ import annotations

import http.client
import json
import math
import os
import re
import ssl
import threading
import time
from contextlib import contextmanager
from dataclasses import dataclass, field
from typing import Any, Iterator
from urllib.parse import quote, urlsplit

TASKS = (
    "image.rendition",
    "video.rendition",
    "video.frame",
    "ai.preview",
    "people.thumbnail",
    "people.grouping",
)

MIN_CONCURRENCY = 1
MAX_CONCURRENCY = 8
LEASE_SECONDS = 120
HEARTBEAT_SECONDS = 15
RENEW_SECONDS = 40

API_TIMEOUT = 15.0
TRANSFER_TIMEOUT = 1800.0
COMPLETE_TIMEOUT = 60.0
CHUNK_SIZE = 1024 * 1024

MAX_INPUT_BYTES = (1 << 53) - 1
MAX_RANGE_SOURCE_BYTES = 10 * 1024**3
MAX_RANGE_BYTES = 1024**2
MAX_RANGE_TOTAL_BYTES = 8 * 1024**2
MAX_RANGE_REQUESTS = 12
MAX_JSON_BYTES = 1024 * 1024
MAX_ERROR_BYTES = 16 * 1024
MAX_TOKEN_BYTES = 2048

JOB_ID = re.compile(r"[A-Za-z0-9_-]{1,128}")
INPUT_BYTES = re.compile(r"[1-9][0-9]{0,29}")
SAFE_NAME = re.compile(r"[a-zA-Z0-9][a-zA-Z0-9_.-]{0,190}")
HEADER_VALUE = re.compile(r"[^\s\x00-\x1f\x7f]{1,2048}")
HOST_ID = re.compile(r"[^\s\x00-\x1f\x7f]{1,128}")
URL_PATH = re.compile(r"(?:/[A-Za-z0-9_.-]+)+/?")
ERROR_CODE = re.compile(r"[A-Z][A-Z0-9_]{0,63}")
DECIMAL = re.compile(r"[0-9]+")

RESOURCE_KEYS = frozenset(
    ("cpuPercent", "memoryBytes", "memoryLimitBytes", "gpuMemoryBytes", "activeJobs", "hostId")
)


class WorkerError(Exception):
    """Only instantiated with safe, static diagnostic messages."""


class ValidationError(WorkerError):
    pass


class TransportError(WorkerError):
    pass


class ProtocolError(WorkerError):
    def __init__(self):
        super().__init__("Invalid response from the worker API.")


class LeaseLost(WorkerError):
    def __init__(self):
        super().__init__("The processing lease is no longer valid.")


class ApiError(WorkerError):
    def __init__(self, status: int, code: str | None = None):
        self.status = status
        self.code = code if isinstance(code, str) and ERROR_CODE.fullmatch(code) else None
        super().__init__(f"Worker API returned HTTP {status}.")

    @property
    def transient(self) -> bool:
        return self.status in (408, 429) or 500 <= self.status < 600

    @property
    def lease_lost(self) -> bool:
        return self.status in (401, 403, 404, 409, 410)


def _is_int(value: object) -> bool:
    return type(value) is int


def _is_finite_number(value: object) -> bool:
    if type(value) not in (int, float):
        return False
    try:
        return math.isfinite(value)
    except OverflowError:
        return False


def _is_secret(value: object) -> bool:
    return isinstance(value, str) and HEADER_VALUE.fullmatch(value) is not None


def _validate_tasks(tasks: object) -> list[str]:
    if isinstance(tasks, (str, bytes, dict)):
        raise ValidationError("tasks must be a non-empty array of supported task names.")
    try:
        values = list(tasks)  # type: ignore[arg-type]
    except TypeError:
        raise ValidationError("tasks must be a non-empty array of supported task names.") from None
    if not 1 <= len(values) <= len(TASKS):
        raise ValidationError("tasks must be a non-empty array of supported task names.")
    result: list[str] = []
    for task in values:
        if not isinstance(task, str) or task not in TASKS or task in result:
            raise ValidationError("tasks must be a non-empty array of supported task names.")
        result.append(task)
    return result


def _validate_concurrency(concurrency: object) -> int:
    if not _is_int(concurrency) or not MIN_CONCURRENCY <= concurrency <= MAX_CONCURRENCY:
        raise ValidationError("concurrency must be an integer from 1 to 8.")
    return concurrency


def _validate_resources(resources: object) -> dict[str, Any]:
    if not isinstance(resources, dict):
        raise ValidationError("resources must be a JSON object.")
    cleaned: dict[str, Any] = {}
    for key, value in resources.items():
        if not isinstance(key, str) or key not in RESOURCE_KEYS:
            raise ValidationError("resources contains an unsupported field.")
        if key == "cpuPercent":
            if not _is_finite_number(value) or not 0 <= value <= 100:
                raise ValidationError("resources.cpuPercent must be a number from 0 to 100.")
        elif key == "hostId":
            if not isinstance(value, str) or HOST_ID.fullmatch(value) is None:
                raise ValidationError("resources.hostId must be a non-empty host identifier.")
        elif not _is_int(value) or not 0 <= value <= MAX_INPUT_BYTES:
            raise ValidationError("resources values must be non-negative integers.")
        cleaned[key] = value
    return cleaned


def _validate_capabilities(capabilities: object) -> dict[str, Any]:
    if not isinstance(capabilities, dict):
        raise ValidationError("capabilities must be a JSON object.")
    for key in capabilities:
        if not isinstance(key, str):
            raise ValidationError("capabilities must be a JSON object.")
    return dict(capabilities)


def _heartbeat_payload(
    tasks: object,
    concurrency: object,
    resources: object = None,
    capabilities: object = None,
) -> dict[str, Any]:
    payload: dict[str, Any] = {
        "tasks": _validate_tasks(tasks),
        "concurrency": _validate_concurrency(concurrency),
    }
    if resources is not None:
        payload["resources"] = _validate_resources(resources)
    if capabilities is not None:
        payload["capabilities"] = _validate_capabilities(capabilities)
    return payload


def _encode_json(payload: object) -> bytes:
    try:
        encoded = json.dumps(
            payload,
            ensure_ascii=True,
            allow_nan=False,
            separators=(",", ":"),
        ).encode("ascii")
    except (TypeError, ValueError, OverflowError, RecursionError):
        raise ValidationError("Invalid JSON request.") from None
    if len(encoded) > MAX_JSON_BYTES:
        raise ValidationError("JSON request is too large.")
    return encoded


def _reject_constant(_value: str) -> None:
    raise ValueError("non-finite JSON number")


def _parse_json_object(data: bytes) -> dict[str, Any]:
    try:
        value = json.loads(data, parse_constant=_reject_constant)
    except (ValueError, RecursionError, UnicodeDecodeError):
        raise ProtocolError() from None
    if type(value) is not dict:
        raise ProtocolError()
    return value


def _extract_code(data: bytes) -> str | None:
    if not data or len(data) > MAX_ERROR_BYTES:
        return None
    try:
        value = json.loads(data, parse_constant=_reject_constant)
    except (ValueError, RecursionError, UnicodeDecodeError):
        return None
    if isinstance(value, dict):
        code = value.get("code")
        if isinstance(code, str) and ERROR_CODE.fullmatch(code):
            return code
    return None


def _expect_empty(value: object) -> None:
    if type(value) is not dict or value:
        raise ProtocolError()


def _read_bounded(response: http.client.HTTPResponse, limit: int) -> bytes:
    data = response.read(limit + 1)
    if len(data) > limit:
        raise ProtocolError()
    return data


def _normalize_url(raw: str, allow_insecure_http: bool) -> str:
    try:
        if not isinstance(raw, str) or not raw or len(raw) > 2048:
            raise ValueError
        if any(not 33 <= ord(char) <= 126 for char in raw) or any(char in raw for char in "\\?#"):
            raise ValueError
        parts = urlsplit(raw)
        if (
            parts.scheme not in ("https", "http")
            or not parts.hostname
            or parts.username is not None
            or parts.password is not None
            or "%" in parts.netloc
            or parts.query
            or parts.fragment
        ):
            raise ValueError
        port = parts.port
        if port == 0:
            raise ValueError
        if parts.scheme == "http" and not allow_insecure_http:
            raise ValueError
        path = parts.path.rstrip("/")
        if path and ("//" in path or URL_PATH.fullmatch(path) is None):
            raise ValueError
        if not path:
            path = "/worker/v2/processing"
        elif path.endswith("/worker/v2/processing"):
            pass
        elif path.endswith("/worker/v2"):
            path = path + "/processing"
        else:
            path = path + "/worker/v2/processing"
        if any(segment in (".", "..") for segment in path.split("/")):
            raise ValueError
        netloc = parts.netloc.lower()
        return parts._replace(netloc=netloc, path=path).geturl()
    except (ValueError, TypeError, UnicodeError):
        raise WorkerError("Invalid worker API URL.") from None


@dataclass(frozen=True, slots=True)
class Config:
    url: str
    token: str = field(repr=False)
    allow_insecure_http: bool = False

    def __post_init__(self) -> None:
        normalized = _normalize_url(self.url, self.allow_insecure_http)
        if not _is_secret(self.token):
            raise WorkerError("Invalid worker bearer token.")
        object.__setattr__(self, "url", normalized)

    @classmethod
    def from_env(
        cls,
        env: dict[str, str] | None = None,
        allow_insecure_http: bool | None = None,
    ) -> "Config":
        source = os.environ if env is None else env
        url = source.get("NINE_DRIVE_PROCESSING_URL") or source.get("NINE_DRIVE_WORKER_URL") or ""
        token = source.get("NINE_DRIVE_PROCESSING_TOKEN") or source.get("NINE_DRIVE_WORKER_TOKEN") or ""
        if allow_insecure_http is None:
            allow_insecure_http = source.get("NINE_DRIVE_ALLOW_HTTP") == "1"
        return cls(url, token, allow_insecure_http=allow_insecure_http)


@dataclass(frozen=True, slots=True)
class Job:
    id: str
    task: str
    params: dict[str, Any]
    input_bytes: int
    priority: int | None = None


@dataclass(slots=True)
class Lease:
    job: Job
    token: str = field(repr=False)
    expires_at: float = field(repr=False)

    def expired(self, now: float | None = None) -> bool:
        return (time.monotonic() if now is None else now) >= self.expires_at

    def remaining(self, now: float | None = None) -> float:
        return max(0.0, self.expires_at - (time.monotonic() if now is None else now))


class InputResponse:
    """Bounded streaming response for `GET /jobs/:id/input`."""

    def __init__(
        self,
        connection: http.client.HTTPConnection,
        response: http.client.HTTPResponse,
        expected_bytes: int,
    ):
        self._connection = connection
        self._response = response
        self._expected = expected_bytes
        self._received = 0
        self._closed = False
        self.content_type = response.getheader("Content-Type")
        self.content_length = expected_bytes

    def __enter__(self) -> "InputResponse":
        return self

    def __exit__(self, *_error: object) -> None:
        self.close()

    def close(self) -> None:
        if self._closed:
            return
        self._closed = True
        try:
            self._response.close()
        except Exception:
            pass
        try:
            self._connection.close()
        except Exception:
            pass

    def iter_bytes(self, chunk_size: int = CHUNK_SIZE) -> Iterator[bytes]:
        if not _is_int(chunk_size) or chunk_size <= 0:
            raise ValidationError("chunk_size must be a positive integer.")
        if self._closed:
            raise ValidationError("The input response is closed.")
        while True:
            try:
                chunk = self._response.read(chunk_size)
            except (http.client.HTTPException, OSError, ValueError):
                raise TransportError("Could not read the worker input stream.") from None
            if not chunk:
                break
            self._received += len(chunk)
            if self._received > self._expected:
                raise ProtocolError()
            yield chunk
        if self._received != self._expected:
            raise ProtocolError()

    def save_to(self, destination: object, chunk_size: int = CHUNK_SIZE) -> int:
        target = None
        opened_path: str | None = None
        if isinstance(destination, (str, os.PathLike)):
            opened_path = os.fspath(destination)
            try:
                target = open(opened_path, "wb")
            except OSError:
                raise WorkerError("Could not write the input file.") from None
        elif hasattr(destination, "write"):
            target = destination
        else:
            raise ValidationError("Input destination must be a path or binary file.")
        total = 0
        try:
            for chunk in self.iter_bytes(chunk_size):
                target.write(chunk)
                total += len(chunk)
        except OSError:
            if opened_path is not None and target is not None:
                try:
                    target.close()
                except OSError:
                    pass
                try:
                    os.unlink(opened_path)
                except OSError:
                    pass
            raise WorkerError("Could not write the input file.") from None
        except BaseException:
            if opened_path is not None and target is not None:
                try:
                    target.close()
                except OSError:
                    pass
                try:
                    os.unlink(opened_path)
                except OSError:
                    pass
            raise
        finally:
            if opened_path is not None and target is not None and not target.closed:
                target.close()
        return total


def range_source_size(job: Job) -> int | None:
    if job.task != "ai.preview" or job.params.get("inputMode") != "range":
        return None
    size = job.params.get("sizeBytes")
    if not _is_finite_number(size) or not 1 <= size <= MAX_RANGE_SOURCE_BYTES or int(size) != size:
        raise ValidationError("Invalid range input size.")
    return int(size)


class RangeInput:
    """Lease-bound, budgeted random access to a preview source."""

    def __init__(self, client: Client, lease: Lease):
        client._require_live(lease)
        size = range_source_size(lease.job)
        if size is None:
            raise ValidationError("The job does not have range input.")
        self.size = size
        self._client = client
        self._lease = lease
        self._bytes = 0
        self._requests = 0
        self._lock = threading.Lock()

    def read(self, start: int, end: int, timeout: float = TRANSFER_TIMEOUT) -> bytes:
        if not _is_int(start) or not _is_int(end) or start < 0 or end < start or end >= self.size:
            raise ValidationError("Invalid input range.")
        length = end - start + 1
        with self._lock:
            if length > MAX_RANGE_BYTES or self._requests >= MAX_RANGE_REQUESTS or self._bytes + length > MAX_RANGE_TOTAL_BYTES:
                raise ValidationError("Range input budget exceeded.")
            self._requests += 1
            self._bytes += length
        return self._client._read_range(self._lease, start, end, self.size, timeout)


def _read_input_length(response: http.client.HTTPResponse, expected: int) -> int:
    encoding = response.getheader("Content-Encoding")
    if encoding is not None and encoding.strip().lower() not in ("", "identity"):
        raise ProtocolError()
    declared = response.getheader("Content-Length")
    if declared is None:
        return expected
    if DECIMAL.fullmatch(declared) is None:
        raise ProtocolError()
    try:
        length = int(declared)
    except ValueError:
        raise ProtocolError() from None
    if length != expected:
        raise ProtocolError()
    return length


@contextmanager
def _output_chunks(
    source: object,
    content_length: int | None,
    chunk_size: int,
) -> Iterator[tuple[int, Iterator[bytes]]]:
    if not _is_int(chunk_size) or chunk_size <= 0:
        raise ValidationError("chunk_size must be a positive integer.")
    if isinstance(source, (bytes, bytearray, memoryview)):
        data = bytes(source)
        length = len(data)
        if content_length is not None and (not _is_int(content_length) or content_length != length):
            raise ValidationError("Invalid output content length.")

        def byte_chunks() -> Iterator[bytes]:
            for start in range(0, length, chunk_size):
                yield data[start : start + chunk_size]

        yield length, byte_chunks()
        return
    if isinstance(source, (str, os.PathLike)):
        if content_length is not None and (not _is_int(content_length) or content_length < 0):
            raise ValidationError("Invalid output content length.")
        try:
            file = open(source, "rb")
        except OSError:
            raise WorkerError("Could not read the output file.") from None
        try:
            length = os.fstat(file.fileno()).st_size
            if content_length is not None and content_length != length:
                raise ValidationError("Invalid output content length.")

            def file_chunks() -> Iterator[bytes]:
                while True:
                    chunk = file.read(chunk_size)
                    if not chunk:
                        break
                    yield chunk

            yield length, file_chunks()
        finally:
            file.close()
        return
    if hasattr(source, "read"):
        available: int | None = None
        try:
            position = source.tell()
            available = os.fstat(source.fileno()).st_size - position
        except (AttributeError, OSError, ValueError):
            try:
                position = source.tell()
                source.seek(0, os.SEEK_END)
                available = source.tell() - position
                source.seek(position)
            except (AttributeError, OSError, ValueError):
                available = None
        if content_length is None:
            if available is None or available < 0:
                raise ValidationError("content_length is required for streaming output sources.")
            length = available
        else:
            if not _is_int(content_length) or content_length < 0:
                raise ValidationError("Invalid output content length.")
            if available is not None and available != content_length:
                raise ValidationError("Invalid output content length.")
            length = content_length

        def stream_chunks() -> Iterator[bytes]:
            while True:
                chunk = source.read(chunk_size)
                if not chunk:
                    break
                if not isinstance(chunk, (bytes, bytearray, memoryview)):
                    raise ValidationError("Output source must yield bytes.")
                yield bytes(chunk)

        yield length, stream_chunks()
        return
    if not _is_int(content_length) or content_length < 0:
        raise ValidationError("content_length is required for streaming output sources.")
    try:
        iterator = iter(source)  # type: ignore[arg-type]
    except TypeError:
        raise ValidationError("Output source must be bytes, a path, a file, or an iterable.") from None

    def iterable_chunks() -> Iterator[bytes]:
        for chunk in iterator:
            if not isinstance(chunk, (bytes, bytearray, memoryview)):
                raise ValidationError("Output source must yield bytes.")
            data = bytes(chunk)
            if data:
                yield data

    yield content_length, iterable_chunks()


class Client:
    def __init__(self, config: Config):
        if not isinstance(config, Config):
            raise WorkerError("Invalid worker configuration.")
        self.config = config
        self._base_path = urlsplit(config.url).path.rstrip("/")

    def _connect(self, timeout: float) -> http.client.HTTPConnection:
        parts = urlsplit(self.config.url)
        if parts.scheme == "https":
            return http.client.HTTPSConnection(
                parts.hostname,
                parts.port,
                timeout=timeout,
                context=ssl.create_default_context(),
            )
        return http.client.HTTPConnection(parts.hostname, parts.port, timeout=timeout)

    def _validate_lease(self, lease: object) -> Lease:
        if (
            not isinstance(lease, Lease)
            or not isinstance(lease.job, Job)
            or not isinstance(lease.job.id, str)
            or JOB_ID.fullmatch(lease.job.id) is None
            or lease.job.id in (".", "..")
            or not isinstance(lease.job.task, str)
            or lease.job.task not in TASKS
            or not _is_int(lease.job.input_bytes)
            or not 1 <= lease.job.input_bytes <= MAX_INPUT_BYTES
            or not _is_secret(lease.token)
        ):
            raise ValidationError("Invalid processing lease.")
        return lease

    def _require_live(self, lease: object) -> Lease:
        checked = self._validate_lease(lease)
        if checked.expired():
            raise LeaseLost()
        return checked

    def _json_headers(self, lease: Lease | None, content_type: str | None) -> dict[str, str]:
        headers = {
            "Accept": "application/json",
            "Authorization": "Bearer " + self.config.token,
            "Connection": "close",
        }
        if lease is not None:
            headers["X-Worker-Lease"] = lease.token
        if content_type is not None:
            headers["Content-Type"] = content_type
        return headers

    def _request_json(
        self,
        method: str,
        path: str,
        *,
        payload: object | None = None,
        lease: Lease | None = None,
        timeout: float = API_TIMEOUT,
    ) -> dict[str, Any]:
        if lease is not None:
            self._require_live(lease)
        body = None
        headers = self._json_headers(lease, "application/json" if payload is not None else None)
        if payload is not None:
            body = _encode_json(payload)
        connection = self._connect(timeout)
        status = 0
        data = b""
        try:
            try:
                connection.request(method, self._base_path + path, body=body, headers=headers)
                response = connection.getresponse()
                status = response.status
                if status == 200:
                    data = _read_bounded(response, MAX_JSON_BYTES)
                else:
                    try:
                        data = _read_bounded(response, MAX_ERROR_BYTES)
                    except (ProtocolError, http.client.HTTPException, OSError, ValueError):
                        data = b""
                response.close()
            except ProtocolError:
                raise
            except (http.client.HTTPException, OSError, ValueError):
                raise TransportError("Could not reach the worker API.") from None
        finally:
            connection.close()
        if status != 200:
            raise ApiError(status, _extract_code(data))
        return _parse_json_object(data)

    def heartbeat(
        self,
        tasks: object,
        concurrency: object,
        resources: object = None,
        capabilities: object = None,
    ) -> None:
        payload = _heartbeat_payload(tasks, concurrency, resources, capabilities)
        response = self._request_json("POST", "/heartbeat", payload={"protocolVersion": 2, "capabilities": payload})
        _expect_empty(response)

    def claim(self, max_input_bytes: str | None = None) -> Lease | None:
        payload = {}
        if max_input_bytes is not None:
            if not isinstance(max_input_bytes, str) or re.fullmatch(r"(?:0|[1-9][0-9]{0,18})", max_input_bytes) is None:
                raise ValidationError("max_input_bytes must be a non-negative decimal string of at most 19 digits.")
            payload["maxInputBytes"] = max_input_bytes
        response = self._request_json("POST", "/claim", payload=payload)
        if "job" not in response:
            raise ProtocolError()
        raw = response["job"]
        if raw is None:
            return None
        if type(raw) is not dict:
            raise ProtocolError()
        job_id = raw.get("id")
        task = raw.get("task")
        lease_token = raw.get("leaseToken")
        params = raw.get("params")
        input_raw = raw.get("inputBytes")
        if (
            not isinstance(job_id, str)
            or JOB_ID.fullmatch(job_id) is None
            or job_id in (".", "..")
            or not isinstance(task, str)
            or task not in TASKS
            or not _is_secret(lease_token)
            or type(params) is not dict
            or not isinstance(input_raw, str)
            or INPUT_BYTES.fullmatch(input_raw) is None
        ):
            raise ProtocolError()
        input_bytes = int(input_raw)
        if not 1 <= input_bytes <= MAX_INPUT_BYTES:
            raise ProtocolError()
        priority = raw.get("priority")
        if "priority" in raw and (not _is_int(priority) or not 0 <= priority <= 4):
            raise ProtocolError()
        job = Job(job_id, task, dict(params), input_bytes, priority)
        try:
            range_source_size(job)
        except ValidationError:
            raise ProtocolError() from None
        return Lease(job, lease_token, time.monotonic() + LEASE_SECONDS)

    def range_input(self, lease: Lease) -> RangeInput:
        return RangeInput(self, lease)

    def _read_range(self, lease: Lease, start: int, end: int, total: int, timeout: float) -> bytes:
        checked = self._require_live(lease)
        connection = self._connect(timeout)
        headers = {
            "Accept": "*/*", "Accept-Encoding": "identity",
            "Authorization": "Bearer " + self.config.token, "Connection": "close",
            "X-Worker-Lease": checked.token, "Range": f"bytes={start}-{end}",
        }
        try:
            connection.request("GET", self._base_path + f"/jobs/{quote(checked.job.id, safe='')}/input", headers=headers)
            response = connection.getresponse()
            if response.status != 206:
                if response.status == 200:
                    raise ProtocolError()
                status = response.status
                try:
                    data = _read_bounded(response, MAX_ERROR_BYTES)
                except (ProtocolError, http.client.HTTPException, OSError, ValueError):
                    data = b""
                raise ApiError(status, _extract_code(data))
            if response.getheader("Content-Range") != f"bytes {start}-{end}/{total}":
                raise ProtocolError()
            _read_input_length(response, end - start + 1)
            data = _read_bounded(response, end - start + 1)
            if len(data) != end - start + 1:
                raise ProtocolError()
            return data
        except (http.client.HTTPException, OSError, ValueError):
            raise TransportError("Could not read the worker input range.") from None
        finally:
            connection.close()

    def open_input(self, lease: Lease, timeout: float = TRANSFER_TIMEOUT) -> InputResponse:
        checked = self._require_live(lease)
        if range_source_size(checked.job) is not None:
            raise ValidationError("Range jobs require range input.")
        connection = self._connect(timeout)
        path = self._base_path + f"/jobs/{quote(checked.job.id, safe='')}/input"
        headers = {
            "Accept": "*/*",
            "Accept-Encoding": "identity",
            "Authorization": "Bearer " + self.config.token,
            "Connection": "close",
            "X-Worker-Lease": checked.token,
        }
        try:
            connection.request("GET", path, headers=headers)
            response = connection.getresponse()
            if response.status != 200:
                status = response.status
                data = b""
                try:
                    data = _read_bounded(response, MAX_ERROR_BYTES)
                except (ProtocolError, http.client.HTTPException, OSError, ValueError):
                    data = b""
                response.close()
                raise ApiError(status, _extract_code(data))
            try:
                _read_input_length(response, checked.job.input_bytes)
            except ProtocolError:
                response.close()
                raise
            return InputResponse(connection, response, checked.job.input_bytes)
        except (ApiError, ProtocolError):
            connection.close()
            raise
        except (http.client.HTTPException, OSError, ValueError):
            connection.close()
            raise TransportError("Could not reach the worker API.") from None

    def stream_input(
        self,
        lease: Lease,
        timeout: float = TRANSFER_TIMEOUT,
        chunk_size: int = CHUNK_SIZE,
    ) -> Iterator[bytes]:
        with self.open_input(lease, timeout=timeout) as response:
            yield from response.iter_bytes(chunk_size)

    def download_input(
        self,
        lease: Lease,
        destination: object,
        timeout: float = TRANSFER_TIMEOUT,
        chunk_size: int = CHUNK_SIZE,
    ) -> int:
        with self.open_input(lease, timeout=timeout) as response:
            return response.save_to(destination, chunk_size=chunk_size)

    def upload_output(
        self,
        lease: Lease,
        name: str,
        source: object,
        content_length: int | None = None,
        content_type: str = "application/octet-stream",
        timeout: float = TRANSFER_TIMEOUT,
        chunk_size: int = CHUNK_SIZE,
    ) -> None:
        checked = self._require_live(lease)
        if not isinstance(name, str) or SAFE_NAME.fullmatch(name) is None:
            raise ValidationError("Output name must be a single flat file name.")
        if not isinstance(content_type, str) or HEADER_VALUE.fullmatch(content_type) is None:
            raise ValidationError("Invalid output content type.")
        with _output_chunks(source, content_length, chunk_size) as (length, chunks):
            connection = self._connect(timeout)
            status = 0
            data = b""
            path = self._base_path + f"/jobs/{quote(checked.job.id, safe='')}/output/{quote(name, safe='')}"
            headers = {
                "Accept": "application/json",
                "Accept-Encoding": "identity",
                "Authorization": "Bearer " + self.config.token,
                "Connection": "close",
                "Content-Length": str(length),
                "Content-Type": content_type,
                "X-Worker-Lease": checked.token,
            }
            try:
                try:
                    connection.putrequest("PUT", path, skip_accept_encoding=True)
                    for header, value in headers.items():
                        connection.putheader(header, value)
                    connection.endheaders()
                    sent = 0
                    for chunk in chunks:
                        if sent + len(chunk) > length:
                            raise ValidationError("Output source exceeded Content-Length.")
                        connection.send(chunk)
                        sent += len(chunk)
                    if sent != length:
                        raise ValidationError("Output source shorter than Content-Length.")
                    response = connection.getresponse()
                    status = response.status
                    if status == 200:
                        data = _read_bounded(response, MAX_JSON_BYTES)
                    else:
                        try:
                            data = _read_bounded(response, MAX_ERROR_BYTES)
                        except (ProtocolError, http.client.HTTPException, OSError, ValueError):
                            data = b""
                    response.close()
                except (ValidationError, ProtocolError):
                    raise
                except (http.client.HTTPException, OSError, ValueError):
                    raise TransportError("Could not reach the worker API.") from None
            finally:
                connection.close()
            if status != 200:
                raise ApiError(status, _extract_code(data))
            _expect_empty(_parse_json_object(data))

    put_output = upload_output

    def renew(
        self,
        lease: Lease,
        progress_percent: int | None = None,
        eta_seconds: int | None = None,
    ) -> float:
        checked = self._require_live(lease)
        payload: dict[str, Any] = {}
        if progress_percent is not None:
            if not _is_int(progress_percent) or not 0 <= progress_percent <= 100:
                raise ValidationError("progress_percent must be an integer from 0 to 100.")
            payload["progressPercent"] = progress_percent
        if eta_seconds is not None:
            if not _is_int(eta_seconds) or not 1 <= eta_seconds <= 604800:
                raise ValidationError("eta_seconds must be an integer from 1 to 604800.")
            payload["etaSeconds"] = eta_seconds
        response = self._request_json(
            "POST",
            f"/jobs/{quote(checked.job.id, safe='')}/renew",
            payload=payload,
            lease=checked,
        )
        _expect_empty(response)
        checked.expires_at = time.monotonic() + LEASE_SECONDS
        return checked.expires_at

    def complete(self, lease: Lease, result: object) -> None:
        checked = self._require_live(lease)
        if not isinstance(result, dict):
            raise ValidationError("result must be a JSON object.")
        response = self._request_json(
            "POST",
            f"/jobs/{quote(checked.job.id, safe='')}/complete",
            payload={"result": result},
            lease=checked,
            timeout=COMPLETE_TIMEOUT,
        )
        _expect_empty(response)

    def fail(self, lease: Lease) -> None:
        self._surrender(lease, "fail")

    def cancel(self, lease: Lease) -> None:
        self._surrender(lease, "cancel")

    def retry(self, lease: Lease) -> None:
        self._surrender(lease, "retry")

    def _surrender(self, lease: Lease, action: str) -> None:
        checked = self._require_live(lease)
        response = self._request_json(
            "POST",
            f"/jobs/{quote(checked.job.id, safe='')}/{action}",
            payload={},
            lease=checked,
        )
        _expect_empty(response)
