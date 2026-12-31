import json
import os
import ssl
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from nine_drive_processing import (
    ApiError,
    Client,
    Config,
    Job,
    Lease,
    LeaseKeeper,
    LeaseLost,
    ProcessingWorker,
    ProtocolError,
    ValidationError,
    WorkerError,
    process_job,
)
from nine_drive_processing.client import MAX_INPUT_BYTES
from nine_drive_processing.scratch import FREE_MARGIN

PREFIX = "/api/worker/v2/processing"
JOB = "fb885c72-c2a9-4634-b26c-28606181e8ee"
TOKEN = "test-worker-token"
LEASE = "test-lease-token"


class MockServer(ThreadingHTTPServer):
    daemon_threads = True


class MockApi(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def _error(self, status, code):
        self._json(status, {"code": code, "message": "sensitive upstream detail"})

    def _json(self, status, data):
        body = json.dumps(data).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        try:
            self.wfile.write(body)
        except OSError:
            pass

    def _raw(self, status, data, content_type):
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        try:
            self.wfile.write(data)
        except OSError:
            pass

    def _handle(self):
        length_header = self.headers.get("Content-Length")
        length = int(length_header) if length_header and length_header.isdigit() else 0
        body = self.rfile.read(length) if length else b""
        parsed = None
        if body:
            try:
                parsed = json.loads(body)
            except (ValueError, UnicodeDecodeError):
                parsed = None
        call = {
            "method": self.command,
            "path": self.path,
            "rel": self.path.removeprefix(PREFIX),
            "headers": {key.lower(): value for key, value in self.headers.items()},
            "body": body,
            "json": parsed,
            "content_length": length_header,
            "transfer_encoding": self.headers.get("Transfer-Encoding"),
        }
        with self.server.lock:
            self.server.calls.append(call)
        rel = call["rel"]
        if rel == "/heartbeat":
            if self.server.redirect:
                self.send_response(307)
                self.send_header("Location", "/must-not-follow")
                self.send_header("Content-Length", "0")
                self.end_headers()
                return
            if self.server.heartbeat_raw is not None:
                self._raw(self.server.heartbeat_status, self.server.heartbeat_raw, "application/json")
            elif self.server.heartbeat_status != 200:
                self._error(self.server.heartbeat_status, self.server.error_code)
            else:
                self._json(200, self.server.heartbeat_response)
            return
        if rel == "/claim":
            if self.server.claim_status != 200:
                self._error(self.server.claim_status, self.server.error_code)
                return
            with self.server.lock:
                if self.server.claim_responses:
                    response = self.server.claim_responses.pop(0)
                else:
                    response = self.server.claim_default
            if self.server.claim_raw is not None:
                self._raw(200, self.server.claim_raw, "application/json")
            else:
                self._json(200, response)
            return
        if rel.startswith(f"/jobs/{JOB}/"):
            action = rel.removeprefix(f"/jobs/{JOB}/")
            if action == "input":
                if self.server.input_status != 200:
                    self._error(self.server.input_status, self.server.error_code)
                else:
                    self.send_response(200)
                    self.send_header("Content-Type", "application/json")
                    self.send_header("X-9Drive-Input", "s3")
                    data = json.dumps({"url": self.server.storage_url + "/input?X-Amz-Signature=test", "etag": '"version"'}).encode()
                    self.send_header("Content-Length", str(len(data)))
                    self.end_headers()
                    self.wfile.write(data)
                return
            if action.startswith("output/"):
                if self.server.output_status != 200:
                    self._error(self.server.output_status, self.server.error_code)
                elif parsed.get("action") == "ack":
                    self.send_response(204)
                    self.end_headers()
                elif self.server.output_response:
                    self._json(200, self.server.output_response)
                else:
                    self._json(200, {"url": self.server.storage_url + "/" + action + "?X-Amz-Signature=test", "headers": {}})
                return
            if action == "renew":
                if self.server.renew_status != 200:
                    self._error(self.server.renew_status, self.server.error_code)
                else:
                    self._json(200, self.server.mutation_response)
                return
            if action == "complete":
                if self.server.complete_status != 200:
                    self._error(self.server.complete_status, self.server.error_code)
                else:
                    self._json(200, self.server.mutation_response)
                return
            if action in ("fail", "cancel", "retry"):
                if self.server.fail_status != 200:
                    self._error(self.server.fail_status, self.server.error_code)
                else:
                    self._json(200, self.server.mutation_response)
                return
        self._json(404, {"code": "NOT_FOUND", "message": "Resource not found."})

    def do_GET(self):
        self._handle()

    def do_POST(self):
        self._handle()

    def do_PUT(self):
        self._handle()


class StorageApi(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_GET(self):
        owner = self.server.owner
        data = owner.input_data
        range_header = self.headers.get("Range")
        if range_header and getattr(owner, "range_enabled", False):
            start, end = map(int, range_header[6:].split("-"))
            data = data[start:end + 1]
            self.send_response(206)
            self.send_header("Content-Range", getattr(owner, "range_header", f"bytes {start}-{end}/{len(owner.input_data)}"))
        else:
            self.send_response(200)
        self.send_header("ETag", '"version"')
        self.send_header("Content-Type", "application/octet-stream")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        if getattr(owner, "stall_input", None) is not None:
            self.wfile.write(data[:1])
            owner.stall_input.set()
            owner.release_input.wait(5)
        else:
            self.wfile.write(data)

    def do_PUT(self):
        length = int(self.headers["Content-Length"])
        body = self.rfile.read(length)
        self.server.owner.storage_calls.append({"method": "PUT", "path": self.path.split("?")[0],
            "headers": {k.lower(): v for k, v in self.headers.items()}, "body": body, "transfer_encoding": self.headers.get("Transfer-Encoding")})
        self.send_response(200)
        self.send_header("Content-Length", "0")
        self.end_headers()


def make_lease(input_bytes=6, task="image.rendition", params=None, token=LEASE, job_id=JOB):
    return Lease(
        Job(job_id, task, params if params is not None else {"width": 640}, input_bytes),
        token,
        time.monotonic() + 120,
    )


class ProcessingClientTests(unittest.TestCase):
    def setUp(self):
        self.server = MockServer(("127.0.0.1", 0), MockApi)
        self.temp_tls = tempfile.TemporaryDirectory()
        key, cert = (str(Path(self.temp_tls.name) / part) for part in ("key.pem", "cert.pem"))
        subprocess.run(["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", key, "-out", cert,
                        "-days", "1", "-subj", "/CN=localhost", "-addext", "subjectAltName=DNS:localhost"],
                       check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        old_cert = os.environ.get("SSL_CERT_FILE")
        os.environ["SSL_CERT_FILE"] = cert
        def cleanup_cert():
            if old_cert is None:
                os.environ.pop("SSL_CERT_FILE", None)
            else:
                os.environ["SSL_CERT_FILE"] = old_cert
            self.temp_tls.cleanup()
        self.addCleanup(cleanup_cert)
        storage = MockServer(("127.0.0.1", 0), StorageApi)
        storage.owner = self.server
        context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        context.load_cert_chain(cert, key)
        storage.socket = context.wrap_socket(storage.socket, server_side=True)
        storage_thread = threading.Thread(target=storage.serve_forever, daemon=True)
        storage_thread.start()
        self.addCleanup(storage.server_close)
        self.addCleanup(storage_thread.join)
        self.addCleanup(storage.shutdown)
        self.server.storage_url = f"https://localhost:{storage.server_port}"
        self.server.storage_calls = []
        self.server.calls = []
        self.server.lock = threading.Lock()
        self.server.redirect = False
        self.server.heartbeat_status = 200
        self.server.heartbeat_response = {}
        self.server.heartbeat_raw = None
        self.server.claim_status = 200
        self.server.claim_responses = []
        self.server.claim_default = {"job": None}
        self.server.claim_raw = None
        self.server.input_data = b"abcdef"
        self.server.input_status = 200
        self.server.output_status = 200
        self.server.output_response = {}
        self.server.renew_status = 200
        self.server.complete_status = 200
        self.server.fail_status = 200
        self.server.mutation_response = {}
        self.server.error_code = "LEASE_STALE"
        loop = threading.Thread(target=self.server.serve_forever, daemon=True)
        loop.start()
        self.addCleanup(self.server.server_close)
        self.addCleanup(loop.join)
        self.addCleanup(self.server.shutdown)
        self.url = f"http://127.0.0.1:{self.server.server_port}{PREFIX}"
        self.config = Config(self.url, TOKEN, allow_insecure_http=True)
        self.client = Client(self.config)

    def storage_calls(self, path):
        return [call for call in self.server.storage_calls if call["path"] == path]

    def calls(self, method=None, rel=None):
        with self.server.lock:
            result = list(self.server.calls)
        if method is not None:
            result = [call for call in result if call["method"] == method]
        if rel is not None:
            result = [call for call in result if call["rel"] == rel]
        return result

    def test_artifact_fixture_metadata_is_transported_not_consumer_validated(self):
        fixtures = json.loads((Path(__file__).resolve().parents[2] / "processing-artifact-fixtures.json").read_text())
        for fixture in fixtures:
            with self.subTest(task=fixture["task"], valid=fixture["valid"]):
                self.client.complete(make_lease(task=fixture["task"]), fixture["result"])
                self.assertEqual(self.calls("POST", f"/jobs/{JOB}/complete")[-1]["json"], {"result": fixture["result"]})

    def test_config_normalizes_https_and_hides_token(self):
        self.assertEqual(
            Config("https://Drive.Example.com/api", "secret").url,
            "https://drive.example.com/api/worker/v2/processing",
        )
        self.assertEqual(
            Config("https://drive.example.com/worker/v2", "secret").url,
            "https://drive.example.com/worker/v2/processing",
        )
        self.assertEqual(
            Config("https://drive.example.com", "secret").url,
            "https://drive.example.com/worker/v2/processing",
        )
        self.assertEqual(
            Config("https://drive.example.com/api/worker/v2/processing/", "secret").url,
            "https://drive.example.com/api/worker/v2/processing",
        )
        self.assertNotIn("top-secret", repr(Config("https://drive.example.com", "top-secret")))
        self.assertNotIn("top-secret", str(Config("https://drive.example.com", "top-secret")))
        with self.assertRaises(WorkerError):
            Config("http://drive.example.com", "secret")
        with self.assertRaises(WorkerError):
            Config("https://drive.example.com/api?x=1", "secret")
        for raw_url, token in [
            ("https://user:pass@drive.example.com", "secret"),
            ("https://drive.example.com/api#fragment", "secret"),
            ("https://drive.example.com/a//b", "secret"),
            ("https://drive.example.com/api", ""),
            ("https://drive.example.com/api", "bad token"),
            ("https://drive.example.com/api", "bad\ntoken"),
            ("ftp://drive.example.com/api", "secret"),
        ]:
            with self.subTest(raw_url=raw_url, token=token), self.assertRaises(WorkerError):
                Config(raw_url, token)
        config = Config.from_env(
            {
                "NINE_DRIVE_PROCESSING_URL": "https://drive.example.com/api",
                "NINE_DRIVE_PROCESSING_TOKEN": "env-token",
            }
        )
        self.assertEqual(config.url, "https://drive.example.com/api/worker/v2/processing")
        config = Config.from_env(
            {
                "NINE_DRIVE_WORKER_URL": "http://127.0.0.1:9/api",
                "NINE_DRIVE_WORKER_TOKEN": "env-token",
                "NINE_DRIVE_ALLOW_HTTP": "1",
            }
        )
        self.assertEqual(config.url, "http://127.0.0.1:9/api/worker/v2/processing")

    def test_heartbeat_payload_and_validation(self):
        self.client.heartbeat(
            ["image.rendition", "video.frame"],
            2,
            resources={"cpuPercent": 12.5, "memoryBytes": 1024, "hostId": "host-1"},
            capabilities={"encoders": ["vp9"]},
        )
        call = self.calls("POST", "/heartbeat")[-1]
        self.assertEqual(call["headers"]["authorization"], f"Bearer {TOKEN}")
        self.assertNotIn("x-worker-lease", call["headers"])
        self.assertEqual(
            call["json"],
            {
                "protocolVersion": 2,
                "capabilities": {
                "tasks": ["image.rendition", "video.frame"],
                "concurrency": 2,
                "resources": {"cpuPercent": 12.5, "memoryBytes": 1024, "hostId": "host-1"},
                "capabilities": {"encoders": ["vp9"]},
                },
            },
        )
        self.client.heartbeat(("video.frame",), 1)
        self.assertEqual(self.calls("POST", "/heartbeat")[-1]["json"], {"protocolVersion": 2, "capabilities": {"tasks": ["video.frame"], "concurrency": 1}})
        before = len(self.calls())
        bad_cases = [
            ([], 1),
            (["unknown.task"], 1),
            (["video.frame", "video.frame"], 1),
            ("video.frame", 1),
            (["video.frame"], 0),
            (["video.frame"], 9),
            (["video.frame"], True),
            (["video.frame"], 1.0),
        ]
        for tasks, concurrency in bad_cases:
            with self.subTest(tasks=tasks, concurrency=concurrency), self.assertRaises(ValidationError):
                self.client.heartbeat(tasks, concurrency)
        for kwargs in [
            {"resources": []},
            {"resources": {"unknown": 1}},
            {"resources": {"cpuPercent": 101}},
            {"resources": {"cpuPercent": float("nan")}},
            {"resources": {"memoryBytes": -1}},
            {"resources": {"hostId": "bad host"}},
            {"capabilities": []},
            {"capabilities": {"x": float("nan")}},
        ]:
            with self.subTest(kwargs=kwargs), self.assertRaises(ValidationError):
                self.client.heartbeat(["video.frame"], 1, **kwargs)
        self.assertEqual(len(self.calls()), before)

    def test_api_errors_redirects_and_secret_safety(self):
        self.server.heartbeat_status = 409
        with self.assertRaises(ApiError) as caught:
            self.client.heartbeat(["video.frame"], 1)
        self.assertEqual(caught.exception.status, 409)
        self.assertEqual(caught.exception.code, "LEASE_STALE")
        self.assertTrue(caught.exception.lease_lost)
        self.assertFalse(caught.exception.transient)
        self.assertNotIn("sensitive", str(caught.exception))
        self.assertNotIn(TOKEN, str(caught.exception))
        self.server.heartbeat_status = 503
        self.server.error_code = "INTERNAL_SERVER_ERROR"
        with self.assertRaises(ApiError) as caught:
            self.client.heartbeat(["video.frame"], 1)
        self.assertTrue(caught.exception.transient)
        self.assertFalse(caught.exception.lease_lost)
        self.server.heartbeat_status = 200
        self.server.error_code = "LEASE_STALE"
        self.server.heartbeat_raw = b"not json"
        with self.assertRaises(ProtocolError):
            self.client.heartbeat(["video.frame"], 1)
        self.server.heartbeat_raw = None
        before = len(self.calls())
        self.server.redirect = True
        with self.assertRaises(ApiError) as caught:
            self.client.heartbeat(["video.frame"], 1)
        self.assertEqual(caught.exception.status, 307)
        self.assertEqual(len(self.calls()), before + 1)
        self.assertEqual(self.calls()[-1]["rel"], "/heartbeat")
        self.assertNotIn(TOKEN, str(caught.exception))

    def test_claim_parsing_and_protocol_errors(self):
        self.assertIsNone(self.client.claim())
        self.assertEqual(self.calls("POST", "/claim")[-1]["json"], {})
        good_job = {
            "id": JOB,
            "task": "video.frame",
            "leaseToken": LEASE,
            "params": {"timestampMs": 1000},
            "inputBytes": "12345",
            "priority": 3,
        }
        self.server.claim_responses = [{"job": good_job}]
        lease = self.client.claim()
        self.assertIsInstance(lease, Lease)
        self.assertEqual(lease.job.id, JOB)
        self.assertEqual(lease.job.task, "video.frame")
        self.assertEqual(lease.job.params, {"timestampMs": 1000})
        self.assertEqual(lease.job.input_bytes, 12345)
        self.assertEqual(lease.job.priority, 3)
        self.assertEqual(lease.token, LEASE)
        self.assertNotIn(LEASE, repr(lease))
        self.assertFalse(lease.expired())
        self.assertAlmostEqual(lease.expires_at, time.monotonic() + 120, delta=2)
        bad_responses = [
            {},
            {"job": []},
            {"job": {**good_job, "id": "bad/id"}},
            {"job": {**good_job, "task": "unknown.task"}},
            {"job": {**good_job, "leaseToken": "bad lease"}},
            {"job": {**good_job, "params": []}},
            {"job": {**good_job, "inputBytes": "0"}},
            {"job": {**good_job, "inputBytes": "abc"}},
            {"job": {**good_job, "inputBytes": str(MAX_INPUT_BYTES + 1)}},
        ]
        for response in bad_responses:
            with self.subTest(response=response):
                self.server.claim_responses = [response]
                with self.assertRaises(ProtocolError):
                    self.client.claim()
        self.server.claim_raw = b"[]"
        with self.assertRaises(ProtocolError):
            self.client.claim()
        self.server.claim_raw = None
        expired = Lease(Job(JOB, "image.rendition", {}, 6), LEASE, time.monotonic() - 1)
        before = len(self.calls())
        with self.assertRaises(LeaseLost):
            self.client.fail(expired)
        self.assertEqual(len(self.calls()), before)

    def test_range_input_and_claim_limit(self):
        self.assertIsNone(self.client.claim(max_input_bytes="1234"))
        self.assertEqual(self.calls("POST", "/claim")[-1]["json"], {"maxInputBytes": "1234"})
        self.assertIsNone(self.client.claim(max_input_bytes="0"))
        for invalid in ("01", 123, "-1"):
            with self.assertRaises(ValidationError):
                self.client.claim(max_input_bytes=invalid)
        lease = make_lease(task="ai.preview", params={"inputMode": "range", "sizeBytes": 6})
        self.server.range_enabled = True
        reader = self.client.range_input(lease)
        self.assertEqual(reader.read(1, 3), b"bcd")
        self.assertEqual(self.calls("GET", f"/jobs/{JOB}/input")[-1]["headers"]["range"], "bytes=1-3")
        with self.assertRaises(ValidationError):
            self.client.open_input(lease)
        with self.assertRaises(ValidationError):
            reader.read(0, 6)
        self.server.range_header = "bytes 0-2/7"
        with self.assertRaises(ProtocolError):
            reader.read(0, 2)
        del self.server.range_header
        for _ in range(10):
            reader.read(0, 0)
        with self.assertRaises(ValidationError):
            reader.read(0, 0)
        self.server.range_enabled = False
        with self.assertRaises(ProtocolError):
            self.client.range_input(lease).read(0, 1)
        for size in (0, True, "6", 10 * 1024**3 + 1):
            with self.assertRaises(ValidationError):
                self.client.range_input(make_lease(task="ai.preview", params={"inputMode": "range", "sizeBytes": size}))

    def test_streaming_input_and_input_errors(self):
        data = bytes(range(256)) * 800
        self.server.input_data = data
        lease = make_lease(input_bytes=len(data))
        with self.client.open_input(lease) as response:
            self.assertEqual(response.content_type, "application/octet-stream")
            self.assertEqual(response.content_length, len(data))
            received = b"".join(response.iter_bytes(4096))
        self.assertEqual(received, data)
        call = self.calls("GET", f"/jobs/{JOB}/input")[-1]
        self.assertEqual(call["headers"]["authorization"], f"Bearer {TOKEN}")
        self.assertEqual(call["headers"]["x-worker-lease"], LEASE)
        with tempfile.TemporaryDirectory() as directory:
            destination = Path(directory) / "input.bin"
            self.assertEqual(self.client.download_input(lease, destination, chunk_size=8192), len(data))
            self.assertEqual(destination.read_bytes(), data)
        chunks = list(self.client.stream_input(lease, chunk_size=7000))
        self.assertEqual(b"".join(chunks), data)
        self.assertTrue(all(len(chunk) <= 7000 for chunk in chunks))
        mismatch = make_lease(input_bytes=len(data) + 1)
        with tempfile.TemporaryDirectory() as directory:
            destination = Path(directory) / "input.bin"
            with self.assertRaises(ProtocolError):
                self.client.download_input(mismatch, destination)
            self.assertFalse(destination.exists())
        self.server.input_status = 409
        with self.assertRaises(ApiError) as caught:
            with self.client.open_input(lease):
                pass
        self.assertTrue(caught.exception.lease_lost)
        self.assertNotIn("sensitive", str(caught.exception))

    def test_streaming_output_and_validation(self):
        payload = b"rendition output " * 20000
        lease = make_lease()
        with tempfile.TemporaryDirectory() as directory:
            source_path = Path(directory) / "rendition.bin"
            source_path.write_bytes(payload)
            self.client.upload_output(
                lease,
                "rendition.bin",
                source_path,
                content_type="application/octet-stream",
            )
        call = self.storage_calls("/output/rendition.bin")[-1]
        self.assertNotIn("authorization", call["headers"])
        self.assertNotIn("x-worker-lease", call["headers"])
        self.assertEqual(call["headers"]["content-length"], str(len(payload)))
        self.assertIsNone(call["transfer_encoding"])
        self.assertEqual(call["body"], payload)
        self.client.put_output(lease, "chunks.bin", [b"ab", b"cd", b"ef"], content_length=6)
        self.assertEqual(self.storage_calls("/output/chunks.bin")[-1]["body"], b"abcdef")
        self.client.upload_output(lease, "bytes.bin", b"xyz")
        self.assertEqual(self.storage_calls("/output/bytes.bin")[-1]["headers"]["content-length"], "3")
        before = len(self.calls())
        for name in ["", "a/b", "../x", ".hidden", "a" * 192, 1]:
            with self.subTest(name=name), self.assertRaises(ValidationError):
                self.client.upload_output(lease, name, b"x")
        with self.assertRaises(ValidationError):
            self.client.upload_output(lease, "x.bin", b"abc", content_length=4)
        with tempfile.TemporaryDirectory() as directory:
            source_path = Path(directory) / "x.bin"
            source_path.write_bytes(b"abc")
            with self.assertRaises(ValidationError):
                self.client.upload_output(lease, "x.bin", source_path, content_length=4)
        with self.assertRaises(ValidationError):
            self.client.upload_output(lease, "x.bin", [b"a", b"b"])
        self.assertEqual(len(self.calls()), before)
        self.server.output_status = 409
        with self.assertRaises(ApiError) as caught:
            self.client.upload_output(lease, "error.bin", b"x")
        self.assertTrue(caught.exception.lease_lost)
        self.assertNotIn("sensitive", str(caught.exception))
        self.server.output_status = 200
        self.server.output_response = {"status": "ok"}
        with self.assertRaises(LeaseLost):
            self.client.upload_output(lease, "bad.bin", b"x")
        with self.assertRaises(ProtocolError):
            self.client.upload_output(make_lease(), "bad.bin", b"x")

    def test_renew_complete_and_fail_mutations(self):
        lease = make_lease()
        old_expires = lease.expires_at
        self.client.renew(lease)
        call = self.calls("POST", f"/jobs/{JOB}/renew")[-1]
        self.assertEqual(call["json"], {})
        self.assertEqual(call["headers"]["x-worker-lease"], LEASE)
        self.assertGreaterEqual(lease.expires_at, old_expires)
        self.client.renew(lease, progress_percent=50, eta_seconds=30)
        self.assertEqual(
            self.calls("POST", f"/jobs/{JOB}/renew")[-1]["json"],
            {"progressPercent": 50, "etaSeconds": 30},
        )
        for kwargs in [
            {"progress_percent": -1},
            {"progress_percent": 101},
            {"progress_percent": True},
            {"progress_percent": 1.5},
            {"eta_seconds": 0},
            {"eta_seconds": 604801},
            {"eta_seconds": False},
        ]:
            with self.subTest(kwargs=kwargs), self.assertRaises(ValidationError):
                self.client.renew(lease, **kwargs)
        result = {"outputs": [{"name": "rendition.bin"}], "frames": 2}
        self.client.complete(lease, result)
        call = self.calls("POST", f"/jobs/{JOB}/complete")[-1]
        self.assertEqual(call["json"], {"result": result})
        self.assertEqual(call["headers"]["x-worker-lease"], LEASE)
        self.client.fail(lease)
        call = self.calls("POST", f"/jobs/{JOB}/fail")[-1]
        self.assertEqual(call["json"], {})
        self.assertEqual(call["headers"]["x-worker-lease"], LEASE)
        for action in ("cancel", "retry"):
            getattr(self.client, action)(lease)
            call = self.calls("POST", f"/jobs/{JOB}/{action}")[-1]
            self.assertEqual(call["json"], {})
            self.assertEqual(call["headers"]["x-worker-lease"], LEASE)
        before = len(self.calls())
        for bad_result in [[], "text", {"bad": float("nan")}]:
            with self.subTest(result=bad_result), self.assertRaises(ValidationError):
                self.client.complete(lease, bad_result)
        self.assertEqual(len(self.calls()), before)
        self.server.mutation_response = {"status": "ok"}
        with self.assertRaises(ProtocolError):
            self.client.renew(lease)
        with self.assertRaises(ProtocolError):
            self.client.fail(lease)
        self.server.mutation_response = {}
        expired = Lease(Job(JOB, "image.rendition", {}, 6), LEASE, time.monotonic() - 1)
        before = len(self.calls())
        with self.assertRaises(LeaseLost):
            self.client.complete(expired, {})
        with self.assertRaises(LeaseLost):
            self.client.renew(expired)
        self.assertEqual(len(self.calls()), before)


class ProcessingRunnerTests(unittest.TestCase):
    def setUp(self):
        ProcessingClientTests.setUp(self)

    def storage_calls(self, path):
        return [call for call in self.server.storage_calls if call["path"] == path]

    def calls(self, method=None, rel=None):
        with self.server.lock:
            result = list(self.server.calls)
        if method is not None:
            result = [call for call in result if call["method"] == method]
        if rel is not None:
            result = [call for call in result if call["rel"] == rel]
        return result

    def wait_until(self, predicate, timeout=3.0):
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            if predicate():
                return True
            time.sleep(0.01)
        self.fail("Timed out waiting for mock server activity.")

    def job(self, input_bytes=6, task="image.rendition", params=None):
        return {
            "job": {
                "id": JOB,
                "task": task,
                "leaseToken": LEASE,
                "params": params if params is not None else {"width": 640},
                "inputBytes": str(input_bytes),
            }
        }

    def test_worker_range_requires_advertisement(self):
        self.server.range_enabled = True
        job = self.job(task="ai.preview", params={"inputMode": "range", "sizeBytes": 6})
        seen = []
        def handler(context):
            self.assertIsNone(context.input_path)
            seen.append(context.range_input.read(2, 4))
            return {}
        self.server.claim_responses = [job]
        worker = ProcessingWorker(self.client, {"ai.preview": handler})
        self.assertEqual(worker.run_once(), 1)
        self.assertEqual(seen, [])
        self.server.claim_responses = [job]
        worker = ProcessingWorker(self.client, {"ai.preview": handler}, capabilities={"tasks": [{"task": "ai.preview", "rangeInput": True}]})
        self.assertEqual(worker.run_once(), 0)
        self.assertEqual(seen, [b"cde"])

    def test_grouping_large_metadata_without_file_input(self):
        request = {"scope": {"snapshot": "s"}, "evidence": "x" * 70_000}
        self.server.claim_responses = [self.job(input_bytes=70_100, task="people.grouping", params={"request": request})]
        def handler(context):
            self.assertIsNone(context.input_path)
            self.assertEqual(context.job.params["request"], request)
            with self.assertRaises(ValidationError):
                context.upload_output("proposal.json", b"{}")
            return {"scope": request["scope"], "joins": []}
        worker = ProcessingWorker(self.client, {"people.grouping": handler})
        self.assertEqual(worker.run_once(), 0)
        self.assertEqual(self.calls("GET", f"/jobs/{JOB}/input"), [])
        self.assertEqual(self.server.storage_calls, [])
        self.assertEqual(self.calls("POST", f"/jobs/{JOB}/complete")[0]["json"]["result"]["scope"], request["scope"])

    def test_worker_processes_job_with_heartbeat_renewal_output_and_shutdown(self):
        self.server.claim_responses = [self.job()]
        handler_state = {}
        with tempfile.TemporaryDirectory() as workspace:
            def handler(context):
                handler_state["directory"] = context.directory
                self.assertEqual(context.input_path.read_bytes(), b"abcdef")
                self.assertEqual(context.job.params, {"width": 640})
                context.renew(progress_percent=25, eta_seconds=10)
                context.set_progress(progress_percent=75, eta_seconds=3)
                time.sleep(0.08)
                context.raise_if_cancelled()
                context.upload_output("out.bin", b"result-bytes", content_length=12)
                return {"output": "out.bin"}

            stop = threading.Event()
            result = []
            worker = ProcessingWorker(
                self.client,
                {"image.rendition": handler},
                tasks=["image.rendition"],
                concurrency=1,
                resources={"hostId": "test-host"},
                capabilities={"encoders": ["vp9"]},
                workspace_root=workspace,
                poll_interval=0.01,
                heartbeat_interval=0.03,
                renew_interval=0.02,
                shutdown_timeout=0.5,
            )
            thread = threading.Thread(target=lambda: result.append(worker.run(stop)), daemon=True)
            thread.start()
            self.wait_until(lambda: bool(self.calls("POST", f"/jobs/{JOB}/complete")))
            stop.set()
            thread.join(timeout=3)
            self.assertFalse(thread.is_alive())
            self.assertEqual(result, [0])
            self.assertFalse(handler_state["directory"].exists())
        heartbeat = self.calls("POST", "/heartbeat")[0]
        self.assertEqual(
            heartbeat["json"],
            {
                "protocolVersion": 2,
                "capabilities": {
                "tasks": ["image.rendition"],
                "concurrency": 1,
                "resources": {"hostId": "test-host"},
                "capabilities": {"encoders": ["vp9"]},
                },
            },
        )
        self.assertGreater(int(self.calls("POST", "/claim")[0]["json"]["maxInputBytes"]), 6)
        input_call = self.calls("GET", f"/jobs/{JOB}/input")[0]
        self.assertEqual(input_call["headers"]["x-worker-lease"], LEASE)
        renew_payloads = [call["json"] for call in self.calls("POST", f"/jobs/{JOB}/renew")]
        self.assertIn({"progressPercent": 25, "etaSeconds": 10}, renew_payloads)
        self.assertIn({"progressPercent": 75, "etaSeconds": 3}, renew_payloads)
        output = self.storage_calls("/output/out.bin")[0]
        self.assertEqual(output["body"], b"result-bytes")
        self.assertEqual(output["headers"]["content-length"], "12")
        self.assertNotIn("x-worker-lease", output["headers"])
        complete = self.calls("POST", f"/jobs/{JOB}/complete")[0]
        self.assertEqual(complete["json"], {"result": {"output": "out.bin"}})
        self.assertEqual(self.calls("POST", f"/jobs/{JOB}/fail"), [])

    def test_worker_reports_failure_without_leaking_details(self):
        self.server.claim_responses = [self.job()]

        def handler(_context):
            raise RuntimeError("private failure details")

        worker = ProcessingWorker(
            self.client,
            {"image.rendition": handler},
            tasks=["image.rendition"],
            concurrency=1,
            poll_interval=0.01,
            heartbeat_interval=0.03,
            renew_interval=0.02,
        )
        self.assertEqual(worker.run_once(), 1)
        fail = self.calls("POST", f"/jobs/{JOB}/fail")[0]
        self.assertEqual(fail["json"], {})
        self.assertEqual(fail["headers"]["x-worker-lease"], LEASE)
        self.assertEqual(self.calls("POST", f"/jobs/{JOB}/complete"), [])
        self.assertEqual(self.storage_calls("/output/out.bin"), [])

    def test_lost_lease_discards_result_without_complete_or_fail(self):
        self.server.claim_responses = [self.job()]
        self.server.renew_status = 409
        lease = make_lease()
        stopped = threading.Event()

        def handler(context):
            deadline = time.monotonic() + 2
            while not context.cancelled and time.monotonic() < deadline:
                time.sleep(0.01)
            return {"output": "discard-me"}

        keeper = LeaseKeeper(self.client, lease, interval=0.02)
        outcome = process_job(
            self.client,
            lease,
            handler,
            keeper=keeper,
            workspace_root=tempfile.gettempdir(),
        )
        self.assertEqual(outcome, "lease lost")
        self.assertTrue(self.calls("POST", f"/jobs/{JOB}/renew"))
        self.assertEqual(self.calls("POST", f"/jobs/{JOB}/complete"), [])
        self.assertEqual(self.calls("POST", f"/jobs/{JOB}/fail"), [])
        stopped.set()

    def test_safe_shutdown_cancels_active_job_and_cleans_workspace(self):
        self.server.claim_responses = [self.job()]
        started = threading.Event()
        observed = {}
        with tempfile.TemporaryDirectory() as workspace:
            def handler(context):
                observed["directory"] = context.directory
                started.set()
                while not context.cancelled:
                    time.sleep(0.01)
                return {"output": "should-not-complete"}

            stop = threading.Event()
            result = []
            worker = ProcessingWorker(
                self.client,
                {"image.rendition": handler},
                tasks=["image.rendition"],
                concurrency=1,
                workspace_root=workspace,
                poll_interval=0.01,
                heartbeat_interval=0.03,
                renew_interval=0.02,
                shutdown_timeout=0.05,
            )
            thread = threading.Thread(target=lambda: result.append(worker.run(stop)), daemon=True)
            thread.start()
            self.assertTrue(started.wait(3))
            stop.set()
            thread.join(timeout=3)
            self.assertFalse(thread.is_alive())
            self.assertEqual(result, [0])
            self.assertFalse(observed["directory"].exists())
        self.assertEqual(self.calls("POST", f"/jobs/{JOB}/complete"), [])
        self.assertEqual(self.calls("POST", f"/jobs/{JOB}/fail"), [])

    def test_shutdown_interrupts_blocked_input_and_cleans_scratch(self):
        self.server.claim_responses = [self.job()]
        self.server.stall_input = threading.Event()
        self.server.release_input = threading.Event()
        with tempfile.TemporaryDirectory() as workspace:
            stop = threading.Event()
            handler_called = threading.Event()
            worker = ProcessingWorker(
                self.client, {"image.rendition": lambda _: handler_called.set()},
                workspace_root=workspace, scratch_output_bytes=32, shutdown_timeout=0.05,
            )
            thread = threading.Thread(target=worker.run, args=(stop,), daemon=True)
            thread.start()
            try:
                self.assertTrue(self.server.stall_input.wait(2))
                self.assertTrue(list(Path(workspace).iterdir()))
                stop.set()
                thread.join(timeout=2)
                self.assertFalse(thread.is_alive())
                self.assertFalse(handler_called.is_set())
                self.assertEqual(list(Path(workspace).iterdir()), [])
                self.assertEqual(self.calls("POST", f"/jobs/{JOB}/fail"), [])
            finally:
                stop.set()
                self.server.release_input.set()

    def test_claim_reserves_output_and_spool_before_concurrent_claims(self):
        worker = ProcessingWorker(
            self.client, {"video.rendition": lambda _: {}}, concurrency=2,
            scratch_bytes=4096, scratch_output_bytes=64,
        )
        claimed = threading.Event()
        release = threading.Event()
        limits = []
        def claim(max_input_bytes):
            limits.append(max_input_bytes)
            claimed.set()
            release.wait(3)
            return None
        with patch("nine_drive_processing.scratch.shutil.disk_usage", return_value=SimpleNamespace(free=FREE_MARGIN + 2048)), \
             patch.object(self.client, "claim", side_effect=claim):
            thread = threading.Thread(target=worker._claim_and_run, daemon=True)
            thread.start()
            try:
                self.assertTrue(claimed.wait(2))
                self.assertIsNone(worker._claim_and_run())
                self.assertEqual(limits, ["1920"])
            finally:
                release.set()
                thread.join(timeout=2)
            self.assertFalse(thread.is_alive())
            self.assertIsNone(worker._claim_and_run())
            self.assertEqual(limits, ["1920", "1920"])

    def test_oversized_claim_is_rejected_before_downloading(self):
        self.server.claim_responses = [self.job(input_bytes=7)]
        worker = ProcessingWorker(
            self.client, {"image.rendition": lambda _: {}}, scratch_bytes=10, scratch_output_bytes=2,
        )
        self.assertEqual(worker.run_once(), 1)
        self.assertEqual(self.calls("POST", "/claim")[0]["json"], {"maxInputBytes": "6"})
        self.assertEqual(self.calls("GET", f"/jobs/{JOB}/input"), [])
        self.assertTrue(self.calls("POST", f"/jobs/{JOB}/fail"))

    def test_runner_option_validation(self):
        with self.assertRaises(ValidationError):
            ProcessingWorker(self.client, {}, tasks=["image.rendition"])
        with self.assertRaises(ValidationError):
            ProcessingWorker(self.client, {"unknown.task": lambda ctx: {}})
        with self.assertRaises(ValidationError):
            ProcessingWorker(
                self.client,
                {"image.rendition": lambda ctx: {}},
                tasks=["image.rendition", "video.frame"],
            )
        with self.assertRaises(ValidationError):
            ProcessingWorker(
                self.client,
                {"image.rendition": lambda ctx: {}},
                tasks=["image.rendition"],
                concurrency=9,
            )
        with self.assertRaises(ValidationError):
            ProcessingWorker(
                self.client,
                {"image.rendition": lambda ctx: {}},
                tasks=["image.rendition"],
                resources={"unknown": 1},
            )


if __name__ == "__main__":
    unittest.main()
