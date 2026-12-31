"""HTTP client for the 9Drive `/worker/v2/processing` protocol."""

from __future__ import annotations

import http.client
import hashlib
import json
import math
import os
import re
import socket
import ssl
import threading
import time
import tempfile
from contextlib import contextmanager
from email.utils import format_datetime, parsedate_to_datetime
from dataclasses import dataclass, field
from typing import Any, Callable, Iterator
from urllib.parse import parse_qs, quote, urlsplit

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
SOCKET_WAIT_SECONDS = 15.0
CANCELLATION_POLL_SECONDS = 0.05
COMPLETE_TIMEOUT = 60.0
CHUNK_SIZE = 1024 * 1024

MAX_INPUT_BYTES = (1 << 53) - 1
MAX_RANGE_SOURCE_BYTES = 10 * 1024**3
MAX_RANGE_BYTES = 1024**2
MAX_RANGE_TOTAL_BYTES = 8 * 1024**2
MAX_RANGE_REQUESTS = 12
MAX_JSON_BYTES = 1024 * 1024
MAX_ENVELOPE_BYTES = 65_536
MAX_GROUPING_BYTES = 67_108_864
MAX_ERROR_BYTES = 16 * 1024
MAX_TOKEN_BYTES = 2048
MAX_OUTPUT_BYTES = 1024**3
MAX_VIDEO_OUTPUT_BYTES = 16 * 1024**3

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
    _run_cancelled: Callable[[], bool] | None = field(default=None, init=False, repr=False, compare=False)
    _workspace: os.PathLike[str] | None = field(default=None, init=False, repr=False, compare=False)
    _spool_limit: int | None = field(default=None, init=False, repr=False, compare=False)

    def expired(self, now: float | None = None) -> bool:
        return (time.monotonic() if now is None else now) >= self.expires_at

    def remaining(self, now: float | None = None) -> float:
        return max(0.0, self.expires_at - (time.monotonic() if now is None else now))


def _deadline(timeout: float, latest: float | None = None) -> float:
    if not _is_finite_number(timeout) or timeout <= 0:
        raise ValidationError("timeout must be a positive finite number.")
    expiry = time.monotonic() + timeout
    return expiry if latest is None else min(expiry, latest)


def _check_deadline(deadline: float, lease_check: Callable[[], None] | None = None) -> Callable[[], None]:
    def check() -> None:
        if lease_check is not None:
            lease_check()
        if time.monotonic() >= deadline:
            raise TransportError("Worker request deadline exceeded.")
    return check


def _socket_timeout(deadline: float, lease: Lease | None = None) -> float:
    wait = min(SOCKET_WAIT_SECONDS, deadline - time.monotonic())
    if lease is not None:
        wait = min(wait, lease.remaining())
    return max(0.001, wait)


class _ConnectionInterrupter:
    """Shut down this request's socket even while http.client is blocked in I/O."""

    def __init__(self, connection: http.client.HTTPConnection, check: Callable[[], None]):
        check()
        self.connection = connection
        self.check = check
        self._response_socket: socket.socket | None = None
        self._done = threading.Event()
        self._thread = threading.Thread(target=self._interrupt, name="9drive-processing-io", daemon=True)
        self._thread.start()

    def connect(self) -> None:
        self.check()
        self.connection.connect()
        self.check()

    def response(self) -> http.client.HTTPResponse:
        self.check()
        # http.client releases conn.sock for Connection: close before returning the body.
        self._response_socket = self.connection.sock
        return self.connection.getresponse()

    def _interrupt(self) -> None:
        while not self._done.wait(CANCELLATION_POLL_SECONDS):
            try:
                self.check()
            except WorkerError:
                sock = self._response_socket or self.connection.sock
                if sock is not None:
                    try:
                        socket.socket.shutdown(sock, socket.SHUT_RDWR)
                    except OSError:
                        if self._response_socket is not None:
                            return
                        continue
                    return

    def close(self) -> None:
        self._done.set()

    def __enter__(self) -> _ConnectionInterrupter:
        return self

    def __exit__(self, *_error: object) -> None:
        self.close()


def _dated_input(ticket: dict[str, Any]) -> tuple[str | None, str | None]:
    if "lastModified" not in ticket:
        return None, None
    modified, digest, url = (ticket.get(key) for key in ("lastModified", "sha256", "url"))
    if ("etag" in ticket or not isinstance(modified, str) or len(modified) != 29 or not isinstance(url, str)
            or not isinstance(digest, str) or not re.fullmatch(r"[0-9a-f]{64}", digest)):
        raise ProtocolError()
    try:
        query = parse_qs(urlsplit(url).query, max_num_fields=100)
        signed = query.get("X-Amz-SignedHeaders", [])
        if (format_datetime(parsedate_to_datetime(modified), usegmt=True) != modified
                or len(signed) != 1 or "if-unmodified-since" not in signed[0].split(";")):
            raise ProtocolError()
    except (ValueError, OverflowError, TypeError):
        raise ProtocolError() from None
    return modified, digest


class InputResponse:
    """Bounded streaming response for `GET /jobs/:id/input`."""

    def __init__(
        self,
        connection: http.client.HTTPConnection,
        response: http.client.HTTPResponse,
        expected_bytes: int,
        check_lease: Any = None,
        digest: str | None = None,
        interrupter: _ConnectionInterrupter | None = None,
    ):
        self._expected_digest = digest
        self._hash = hashlib.sha256() if digest else None
        self._connection = connection
        self._response = response
        self._expected = expected_bytes
        self._received = 0
        self._closed = False
        self._check_lease = check_lease
        self._interrupter = interrupter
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
        if self._interrupter is not None:
            self._interrupter.close()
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
            if self._check_lease is not None:
                self._check_lease()
            try:
                chunk = self._response.read(chunk_size)
            except (http.client.HTTPException, OSError, ValueError):
                if self._check_lease is not None:
                    self._check_lease()
                raise TransportError("Could not read the worker input stream.") from None
            if self._check_lease is not None:
                self._check_lease()
            if not chunk:
                if self._interrupter is not None:
                    self._interrupter.close()
                break
            self._received += len(chunk)
            if self._received > self._expected:
                raise ProtocolError()
            if self._hash is not None:
                self._hash.update(chunk)
            yield chunk
        if self._hash is not None and self._hash.hexdigest() != self._expected_digest:
            raise ProtocolError()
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
                if target.write(chunk) != len(chunk):
                    raise OSError("short write")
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


def _conditional_create_conflict(status: int, headers: dict[str, str]) -> bool:
    return status == 412 and any(k.lower() == "if-none-match" and v == "*" for k, v in headers.items())


def _put_output(connection: http.client.HTTPSConnection, target: str, headers: dict[str, str],
                length: int, spool: Any, check: Callable[[], None]) -> None:
    response = None
    try:
        with _ConnectionInterrupter(connection, check) as request:
            request.connect()
            spool.seek(0)
            connection.putrequest("PUT", target, skip_accept_encoding=True)
            if not any(k.lower() == "content-length" for k in headers):
                connection.putheader("Content-Length", str(length))
            for key, value in headers.items():
                connection.putheader(key, value)
            connection.endheaders()
            while True:
                check()
                chunk = spool.read(CHUNK_SIZE)
                if not chunk:
                    break
                connection.send(chunk)
            response = request.response()
            check()
            if not 200 <= response.status < 300 and not _conditional_create_conflict(response.status, headers):
                raise ProtocolError()
    except (http.client.HTTPException, OSError, ValueError):
        check()
        raise TransportError("Could not upload to direct storage.") from None
    finally:
        if response is not None:
            response.close()
        connection.close()


def _verify_upload(client, ticket: dict[str, Any], declaration: dict[str, Any], check, timeout: float) -> tuple[str | None, str | None]:
    dated = "lastModified" in ticket
    etag: str | None = None
    modified: str | None = None
    if dated:
        if set(ticket) != {"url", "lastModified", "sha256"}:
            raise ProtocolError()
        modified, digest = _dated_input(ticket)
        if digest != declaration["digest"]:
            raise ProtocolError()
        condition = ("If-Unmodified-Since", modified)
        signed_header = "if-unmodified-since"
    else:
        if set(ticket) not in ({"etag", "url"}, {"etag", "sha256", "url"}):
            raise ProtocolError()
        etag = ticket.get("etag")
        if (not isinstance(etag, str) or len(etag) > 1024
                or re.fullmatch(r'"[^"\x00-\x1f\x7f]+"', etag) is None):
            raise ProtocolError()
        if "sha256" in ticket:
            expected_digest = ticket.get("sha256")
            if (not isinstance(expected_digest, str)
                    or re.fullmatch(r"[0-9a-f]{64}", expected_digest) is None
                    or expected_digest != declaration["digest"]):
                raise ProtocolError()
        condition = ("If-Match", etag)
        signed_header = "if-match"
    connection, target = Client._storage(client, ticket["url"], timeout)
    response = None
    try:
        signed = parse_qs(urlsplit(target).query, max_num_fields=100).get("X-Amz-SignedHeaders", [])
        if len(signed) != 1 or signed_header not in signed[0].split(";"):
            raise ProtocolError()
        with _ConnectionInterrupter(connection, check) as request:
            request.connect()
            connection.request("GET", target, headers={condition[0]: condition[1], "Accept-Encoding": "identity", "Connection": "close"})
            response = request.response()
            expected = declaration["bytes"]
            generation_ok = response.getheader("Last-Modified") == modified if dated else response.getheader("ETag") == etag
            if (response.status != 200 or not generation_ok
                    or response.getheader("Content-Length") != str(expected)):
                raise ProtocolError()
            _read_input_length(response, expected)
            remaining = expected
            digest = hashlib.sha256()
            while remaining:
                check()
                chunk = response.read(min(CHUNK_SIZE, remaining))
                check()
                if not chunk:
                    raise ProtocolError()
                remaining -= len(chunk)
                digest.update(chunk)
            extra = response.read(1)
            check()
            if extra or digest.hexdigest() != declaration["digest"]:
                raise ProtocolError()
        return (None, modified) if dated else (etag, None)
    except (http.client.HTTPException, OSError, ValueError):
        check()
        raise TransportError("Could not verify direct storage output.") from None
    finally:
        if response is not None:
            response.close()
        connection.close()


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
                try:
                    while True:
                        chunk = file.read(chunk_size)
                        if not chunk:
                            break
                        yield chunk
                except OSError:
                    raise WorkerError("Could not read the output file.") from None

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
                view = memoryview(chunk)
                for start in range(0, len(view), chunk_size):
                    yield bytes(view[start:start + chunk_size])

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
            view = memoryview(chunk)
            for start in range(0, len(view), chunk_size):
                yield bytes(view[start:start + chunk_size])

    yield content_length, iterable_chunks()


@contextmanager
def _private_spool(root: os.PathLike[str] | None) -> Iterator[Any]:
    try:
        with tempfile.TemporaryFile(mode="w+b", dir=root) as spool:
            yield spool
    except OSError:
        raise WorkerError("Could not store the output temporarily.") from None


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
        if checked.expired() or (checked._run_cancelled is not None and checked._run_cancelled()):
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
        extra_headers: dict[str, str] | None = None,
        expect_no_content: bool = False,
        allow_readback: bool = False,
        require_input_ticket: bool = False,
        claim_response: bool = False,
        latest_deadline: float | None = None,
    ) -> dict[str, Any]:
        deadline = _deadline(timeout, latest_deadline)
        check = _check_deadline(deadline, self._pin(lease) if lease is not None else None)
        body = None
        headers = self._json_headers(lease, "application/json" if payload is not None else None)
        if extra_headers:
            headers.update(extra_headers)
        if payload is not None:
            body = _encode_json(payload)
        check()
        connection = self._connect(_socket_timeout(deadline, lease))
        status = 0
        data = b""
        response = None
        try:
            with _ConnectionInterrupter(connection, check) as request:
                request.connect()
                connection.request(method, self._base_path + path, body=body, headers=headers)
                response = request.response()
                status = response.status
                if status == 200:
                    if require_input_ticket and response.getheader("X-9Drive-Input") != "s3":
                        raise ProtocolError()
                    data = _read_bounded(response, MAX_GROUPING_BYTES + MAX_ENVELOPE_BYTES if claim_response else MAX_ENVELOPE_BYTES)
                elif status == 202 and allow_readback:
                    data = _read_bounded(response, MAX_ERROR_BYTES)
                elif status == 204 and expect_no_content:
                    data = _read_bounded(response, 0)
                else:
                    try:
                        data = _read_bounded(response, MAX_ERROR_BYTES)
                    except (ProtocolError, http.client.HTTPException, OSError, ValueError):
                        data = b""
        except (http.client.HTTPException, OSError, ValueError):
            check()
            raise TransportError("Could not reach the worker API.") from None
        finally:
            if response is not None:
                response.close()
            connection.close()
        check()
        if status == 204 and expect_no_content:
            return {}
        if status == 202 and allow_readback:
            ticket = _parse_json_object(data)
            if not ticket:
                raise ProtocolError()
            return ticket
        if status != 200 or expect_no_content:
            error = ApiError(status, _extract_code(data))
            if lease is not None and error.lease_lost:
                lease.expires_at = 0
            raise error
        value = _parse_json_object(data)
        if claim_response and len(data) > MAX_ENVELOPE_BYTES:
            job = value.get("job")
            if type(job) is not dict or job.get("task") != "people.grouping":
                raise ProtocolError()
        check()
        return value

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
        started = time.monotonic()
        response = self._request_json("POST", "/claim", payload=payload, claim_response=True)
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
        return Lease(job, lease_token, started + LEASE_SECONDS)

    def range_input(self, lease: Lease) -> RangeInput:
        return RangeInput(self, lease)

    def _pin(self, lease: Lease) -> Any:
        self._require_live(lease)
        job, token, cancelled = lease.job, lease.token, lease._run_cancelled
        def check() -> None:
            if lease.job is not job or lease.token != token or (cancelled is not None and cancelled()):
                raise LeaseLost()
            self._require_live(lease)
        return check

    def _storage(self, url: object, timeout: float) -> tuple[http.client.HTTPSConnection, str]:
        try:
            if not isinstance(url, str) or len(url) > 8192 or any(ord(c) < 33 or ord(c) > 126 for c in url) or "\\" in url:
                raise ValueError()
            parts = urlsplit(url)
            if parts.scheme != "https" or not parts.hostname or parts.username is not None or parts.password is not None or parts.fragment or parts.port == 0:
                raise ValueError()
            if parts.hostname.lower() == (urlsplit(self.config.url).hostname or "").lower():
                raise ValueError()
            if not parse_qs(parts.query, max_num_fields=100).get("X-Amz-Signature"):
                raise ValueError()
            path = parts.path or "/"
            if parts.query:
                path += "?" + parts.query
            return http.client.HTTPSConnection(parts.hostname, parts.port, timeout=timeout, context=ssl.create_default_context()), path
        except (ValueError, TypeError, UnicodeError):
            raise ProtocolError() from None

    def _input_ticket(self, lease: Lease, range_header: str | None, deadline: float) -> tuple[object, str | None, str | None, str | None]:
        headers = {"Range": range_header} if range_header else None
        ticket = self._request_json("GET", f"/jobs/{quote(lease.job.id, safe='')}/input", lease=lease,
                                    extra_headers=headers, require_input_ticket=True, latest_deadline=deadline)
        etag = ticket.get("etag")
        if etag is not None and (not isinstance(etag, str) or not etag or len(etag) > 2048 or any(ord(c) < 32 or ord(c) == 127 for c in etag)):
            raise ProtocolError()
        return ticket.get("url"), etag, *_dated_input(ticket)

    def _open_storage_input(self, lease: Lease, timeout: float, start: int | None = None,
                            end: int | None = None, total: int | None = None) -> InputResponse:
        deadline = _deadline(timeout)
        check = _check_deadline(deadline, self._pin(lease))
        range_header = f"bytes={start}-{end}" if start is not None else None
        url, etag, modified, digest = self._input_ticket(lease, range_header, deadline)
        check()
        connection, path = self._storage(url, _socket_timeout(deadline, lease))
        headers = {"Accept-Encoding": "identity", "Connection": "close"}
        if etag is not None:
            headers["If-Match"] = etag
        if modified is not None:
            headers["If-Unmodified-Since"] = modified
        if range_header:
            headers["Range"] = range_header
        expected = end - start + 1 if start is not None and end is not None else lease.job.input_bytes
        request = _ConnectionInterrupter(connection, check)
        response = None
        try:
            request.connect()
            connection.request("GET", path, headers=headers)
            response = request.response()
            check()
            if modified is not None and response.getheader("Last-Modified") != modified:
                raise ProtocolError()
            if etag is not None and response.getheader("ETag") != etag:
                raise ProtocolError()
            if response.status not in ((200, 206) if range_header else (200,)):
                raise ProtocolError()
            if range_header and response.getheader("Content-Range") != f"bytes {start}-{end}/{total}":
                raise ProtocolError()
            _read_input_length(response, expected)
            return InputResponse(connection, response, expected, check,
                                 digest if start is None or expected == total else None, request)
        except BaseException as error:
            request.close()
            if response is not None:
                response.close()
            connection.close()
            if isinstance(error, (http.client.HTTPException, OSError, ValueError)):
                check()
                raise TransportError("Could not read direct storage input.") from None
            raise

    def _read_range(self, lease: Lease, start: int, end: int, total: int, timeout: float) -> bytes:
        with self._open_storage_input(lease, timeout, start, end, total) as response:
            return b"".join(response.iter_bytes())

    def open_input(self, lease: Lease, timeout: float = TRANSFER_TIMEOUT) -> InputResponse:
        self._require_live(lease)
        if lease.job.task == "people.grouping" or range_source_size(lease.job) is not None:
            raise ValidationError("This job does not have whole-file input.")
        return self._open_storage_input(lease, timeout)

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
        deadline = _deadline(timeout)
        check = _check_deadline(deadline, self._pin(lease))
        if not _is_int(chunk_size) or chunk_size <= 0:
            raise ValidationError("chunk_size must be a positive integer.")
        if lease.job.task == "people.grouping":
            raise ValidationError("Grouping jobs do not upload files.")
        if not isinstance(name, str) or SAFE_NAME.fullmatch(name) is None:
            raise ValidationError("Output name must be a single flat file name.")
        if not isinstance(content_type, str) or HEADER_VALUE.fullmatch(content_type) is None:
            raise ValidationError("Invalid output content type.")
        # Spool once so even non-seekable sources are digest-bound and cannot change between signing and PUT.
        with _output_chunks(source, content_length, min(chunk_size, CHUNK_SIZE)) as (length, chunks):
            limit = MAX_VIDEO_OUTPUT_BYTES if lease.job.task == "video.rendition" else MAX_OUTPUT_BYTES
            if lease._spool_limit is not None:
                limit = min(limit, lease._spool_limit)
            if length > limit:
                raise ValidationError("Output exceeds the local size limit.")
            digest = hashlib.sha256()
            with _private_spool(lease._workspace) as spool:
                written = 0
                for chunk in chunks:
                    check()
                    written += len(chunk)
                    if written > length:
                        raise ValidationError("Output source exceeded Content-Length.")
                    digest.update(chunk)
                    spool.write(chunk)
                if written != length:
                    raise ValidationError("Output source shorter than Content-Length.")
                declaration = {"bytes": length, "digest": digest.hexdigest()}
                path = f"/jobs/{quote(lease.job.id, safe='')}/output/{quote(name, safe='')}"
                ticket = self._request_json("POST", path, payload={"action": "sign", **declaration},
                                            lease=lease, latest_deadline=deadline)
                check()
                headers = ticket.get("headers")
                if type(headers) is not dict:
                    raise ProtocolError()
                clean = {}
                for key, value in headers.items():
                    if (not isinstance(key, str) or re.fullmatch(r"[A-Za-z0-9!#$%&'*+.^_`|~-]+", key) is None
                        or key.lower() in ("authorization", "cookie", "proxy-authorization", "x-worker-lease", "host", "transfer-encoding")
                        or not isinstance(value, str) or any(ord(c) < 32 or ord(c) == 127 for c in value)):
                        raise ProtocolError()
                    if key.lower() == "content-length" and value != str(length):
                        raise ProtocolError()
                    if any(existing.lower() == key.lower() for existing in clean):
                        raise ProtocolError()
                    clean[key] = value
                connection, target = self._storage(ticket.get("url"), _socket_timeout(deadline, lease))
                _put_output(connection, target, clean, length, spool, check)
            # No later phase reuses the spool. Release it before readback.
            check()
            ack = {"action": "ack", **declaration}
            challenge = self._request_json("POST", path, payload=ack, lease=lease,
                                           expect_no_content=True, allow_readback=True, latest_deadline=deadline)
            if challenge:
                check()
                verified_etag, verified_modified = _verify_upload(self, challenge, declaration, check,
                                                                   _socket_timeout(deadline, lease))
                if verified_etag is not None:
                    ack["verifiedEtag"] = verified_etag
                if verified_modified is not None:
                    ack["verifiedLastModified"] = verified_modified
                self._request_json("POST", path, payload=ack, lease=lease,
                                   expect_no_content=True, latest_deadline=deadline)
            check()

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
        started = time.monotonic()
        response = self._request_json(
            "POST",
            f"/jobs/{quote(checked.job.id, safe='')}/renew",
            payload=payload,
            lease=checked,
        )
        _expect_empty(response)
        checked.expires_at = started + LEASE_SECONDS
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
