from io import BytesIO
import json
import hashlib
import os
import ssl
import subprocess
import tempfile
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
import time
import unittest
from unittest.mock import patch

from nine_drive_processing import (
    AI_TASKS, COMPRESSION_TASKS, MEDIA_TASKS, TASKS, ApiError, LeaseLost,
    NativeClient, NativeLease, ProtocolError, ValidationError,
)


_GOLDEN = Path(__file__).resolve().parents[3] / 'contracts/ai/profile-digests.fixture.json'
_PINNED_CLAIMS = {row['task']: row for row in json.loads(_GOLDEN.read_text(encoding='utf-8'))}
_DIGESTS = {(row['task'], row['modelId'], row['modelRevision']): row['profileDigest']
            for row in _PINNED_CLAIMS.values()}


class NativeTests(unittest.TestCase):
    def client(self, namespace, *, lookup=_DIGESTS.get):
        return NativeClient("https://example.test/api/worker/v2/" + namespace, "secret", namespace,
                            profile_digest_for=lookup)

    def test_task_catalogue_and_namespace_paths(self):
        self.assertEqual(len(TASKS + MEDIA_TASKS + COMPRESSION_TASKS + AI_TASKS), 16)
        for namespace in ("media", "compression", "ai"):
            self.assertEqual(self.client(namespace).config.url, "https://example.test/api/worker/v2/" + namespace)
        with self.assertRaises(Exception):
            NativeClient("http://example.test", "secret", "media")

    def test_claim_all_native_tasks_and_hide_lease(self):
        for namespace, tasks in (("media", MEDIA_TASKS), ("compression", COMPRESSION_TASKS), ("ai", AI_TASKS)):
            client = self.client(namespace)
            for task in tasks:
                job = {"id": "abc", "task": task, "leaseToken": "private"}
                if namespace == "ai":
                    job["schemaVersion"] = 4
                    job.update(_PINNED_CLAIMS.get(task, {}))
                with patch.object(client, "_json", return_value={"job": job}):
                    lease = client.claim()
                self.assertEqual(lease.job["task"], task)
                self.assertNotIn("private", repr(lease))
                self.assertNotIn("leaseToken", lease.job)
        with patch.object(client, "_json", return_value={"job": {"id": "abc", "task": "bad", "leaseToken": "private"}}):
            with self.assertRaises(ProtocolError):
                client.claim()

    def test_envelopes_and_terminal_actions(self):
        client = self.client("ai")
        lease = NativeLease({"id": "abc", "task": "image.ocr"}, "private", time.monotonic() + 30)
        with patch.object(client, "_json", return_value={"status": "completed"}) as request:
            grants = [{"task": "image.ocr", "modelId": "fixture", "modelRevision": "v1"}]
            client.register("enrollment", grants)
            request.assert_called_with("POST", "/register", {"enrollmentToken": "enrollment", "protocolVersion": 2,
                "aiSchemaVersion": 4, "grants": grants})
            client.heartbeat({})
            request.assert_called_with("POST", "/heartbeat", {"protocolVersion": 2, "aiSchemaVersion": 4, "capabilities": {}})
            with self.assertRaises(ValidationError):
                client.action(lease, "complete", {"schemaVersion": 2, "result": {"text": ""}})
            client.action(lease, "complete", {"schemaVersion": 4, "result": {"text": ""}})
            self.assertEqual(request.call_args.args[1], "/jobs/abc/complete")
        with self.assertRaises(LeaseLost):
            client.renew(lease)

    def test_legacy_ai_claim_rejected_without_changing_non_ai_heartbeat(self):
        ai = self.client("ai")
        old_job = {"id": "abc", "task": "image.ocr", "leaseToken": "fixture", "schemaVersion": 2}
        with patch.object(ai, "_json", return_value={"job": old_job}), self.assertRaises(ProtocolError):
            ai.claim()
        media = self.client("media")
        with patch.object(media, "_json", return_value={}) as request:
            media.heartbeat({})
            request.assert_called_with("POST", "/heartbeat", {"protocolVersion": 2, "capabilities": {}})

    def test_compression_claim_capacity_validation(self):
        client = self.client("compression")
        with patch.object(client, "_json", return_value={"job": None}) as request:
            self.assertIsNone(client.claim(max_input_bytes="1024"))
            self.assertEqual(request.call_args.args[2], {"maxInputBytes": "1024"})
        for value in ("01", "-1", 10):
            with self.assertRaises(ValidationError):
                client.claim(max_input_bytes=value)
        with self.assertRaises(ValidationError):
            self.client("media").claim(max_input_bytes="1")

    def test_profile_digest_required_only_for_pinned_ai(self):
        ai = self.client("ai")
        pinned = {"id": "abc", "leaseToken": "fixture", "schemaVersion": 4, **_PINNED_CLAIMS["face.analysis"]}
        missing_digest = {key: value for key, value in pinned.items() if key != "profileDigest"}
        for bad in (missing_digest, {**pinned, "profileDigest": "0" * 64}, {**pinned, "modelRevision": "unknown"},
                    {**pinned, "task": "image.ocr"}):
            with patch.object(ai, "_json", return_value={"job": bad}), self.assertRaises(ProtocolError):
                ai.claim()
        no_catalog = self.client("ai", lookup=None)
        with patch.object(no_catalog, "_json", return_value={"job": pinned}), self.assertRaises(ProtocolError):
            no_catalog.claim()
        lease = NativeLease(missing_digest, "fixture", time.monotonic() + 30)
        with patch.object(ai, "_request") as request, patch.object(ai, "_connection") as connection:
            with self.assertRaises(ProtocolError):
                ai.input(lease, max_bytes=128)
            with self.assertRaises(ProtocolError):
                ai.download_input(lease, BytesIO(), max_bytes=128)
            request.assert_not_called()
            connection.assert_not_called()

    def test_reject_bad_ids_and_nonpositive_limits(self):
        client = self.client("media")
        lease = NativeLease({"id": "../bad"}, "private", time.monotonic() + 30)
        with self.assertRaises(ValidationError):
            client.renew(lease)
        with self.assertRaises(ValidationError):
            client.input(lease, max_bytes=0)



# An isolated TLS object store and a separate JSON-only control listener.
WEBP = (Path(__file__).resolve().parents[3] / "worker/examples/real_models/fixture/cat-preview-384.webp").read_bytes()


class NativeFixture(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def send_json(self, status, obj):
        raw = json.dumps(obj).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def handle_all(self):
        length = int(self.headers.get("Content-Length", "0"))
        body = self.rfile.read(length)
        owner = self.server.owner
        call = (self.command, self.path, {k.lower(): v for k, v in self.headers.items()}, body)
        if self.server.is_storage:
            owner.storage_calls.append(call)
            if owner.expired:
                self.send_response(403)
                self.send_header("Content-Length", "0")
                self.end_headers()
                return
            if owner.redirect:
                self.send_response(307)
                self.send_header("Location", "/redirect")
                self.send_header("Content-Length", "0")
                self.end_headers()
                return
            if self.command == "PUT":
                owner.uploads.append(body)
                self.send_response(200)
                self.send_header("Content-Length", "0")
                self.end_headers()
                return
            data = owner.storage_data
            self.send_response(200)
            self.send_header("Content-Length", str(len(data)))
            self.send_header("ETag", '"v1"')
            self.send_header("Content-Type", "image/webp")
            self.end_headers()
            self.wfile.write(data)
            return
        owner.control_calls.append(call)
        data = json.loads(body) if body else {}
        url = owner.storage_url + "/object?X-Amz-Signature=fixture"
        if self.path.endswith("/input"):
            if "/ai/" in self.path:
                self.send_json(200, {"frames": [{"url": url, "bytes": len(owner.storage_data),
                    "sha256": hashlib.sha256(owner.storage_data).hexdigest() if not owner.bad_digest else "0" * 64,
                    "mimeType": "image/webp"}]})
            else:
                self.send_json(200, {"url": url, "etag": '"v1"'})
            return
        if self.path.endswith("/result"):
            if data["action"] == "ack" and owner.fail_ack:
                self.send_json(409, {"code": "LEASE_STALE"})
            elif data["action"] == "ack" and owner.readback and "verifiedEtag" not in data:
                self.send_json(202, {"url": url + "&X-Amz-SignedHeaders=host%3Bif-match", "etag": '"v1"'})
            elif data["action"] == "ack":
                self.send_response(204)
                self.end_headers()
            else:
                self.send_json(200, {"url": url, "headers": {"content-length": str(data["bytes"])}})
            return
        if self.path.endswith("/direct"):
            action = data["action"]
            if action == "input":
                self.send_json(200, {"url": url, "etag": '"v1"'})
            elif action == "part":
                self.send_json(200, {"url": url})
            elif action == "ack":
                self.send_json(200, {"offset": str(int(data["offset"]) + len(owner.uploads[-1]))})
            elif action == "verify":
                self.send_json(200, {"url": url, "etag": '"v1"', "sizeBytes": str(len(owner.storage_data)),
                    "sha256": hashlib.sha256(owner.storage_data).hexdigest()})
            return
        if self.path.endswith("/output"):
            self.send_json(200, {"offset": "0", "chunkSize": "16777216"})
            return
        self.send_json(404, {"code": "NOT_FOUND"})

    do_GET = handle_all
    do_POST = handle_all
    do_PUT = handle_all


class NativeDirectTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.temp = tempfile.TemporaryDirectory()
        key, cert = (str(Path(cls.temp.name) / p) for p in ("key.pem", "cert.pem"))
        subprocess.run(["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", key, "-out", cert,
                        "-days", "1", "-subj", "/CN=localhost", "-addext", "subjectAltName=DNS:localhost"],
                       check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        cls.old_cert = os.environ.get("SSL_CERT_FILE")
        os.environ["SSL_CERT_FILE"] = cert
        cls.storage = ThreadingHTTPServer(("127.0.0.1", 0), NativeFixture)
        cls.control = ThreadingHTTPServer(("127.0.0.1", 0), NativeFixture)
        cls.storage_url = f"https://localhost:{cls.storage.server_port}"
        context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        context.load_cert_chain(cert, key)
        cls.storage.socket = context.wrap_socket(cls.storage.socket, server_side=True)
        for server, is_storage in ((cls.storage, True), (cls.control, False)):
            server.owner = cls
            server.is_storage = is_storage
            threading.Thread(target=server.serve_forever, daemon=True).start()

    @classmethod
    def tearDownClass(cls):
        for server in (cls.control, cls.storage):
            server.shutdown()
            server.server_close()
        if cls.old_cert is None:
            os.environ.pop("SSL_CERT_FILE", None)
        else:
            os.environ["SSL_CERT_FILE"] = cls.old_cert
        cls.temp.cleanup()

    def setUp(self):
        cls = type(self)
        cls.control_calls, cls.storage_calls, cls.uploads = [], [], []
        cls.readback = False
        cls.storage_data, cls.bad_digest, cls.redirect, cls.fail_ack, cls.expired = b"abcdef", False, False, False, False

    def client(self, namespace):
        return NativeClient(f"http://127.0.0.1:{self.control.server_port}/api", "worker-secret", namespace,
                            allow_insecure_http=True, profile_digest_for=_DIGESTS.get)

    def lease(self, namespace):
        tasks = {"media": "image.thumbnail", "compression": "image.compress", "ai": "image.ocr"}
        return NativeLease({"id": "abc", "task": tasks[namespace], "sizeBytes": str(len(type(self).storage_data)),
                            "mimeType": "image/jpeg", "schemaVersion": 4}, "lease-secret", time.monotonic() + 60)

    def assert_isolated(self):
        for _, _, headers, body in type(self).storage_calls:
            self.assertNotIn("authorization", headers)
            self.assertNotIn("x-worker-lease", headers)
            self.assertNotIn("x-ai-schema-version", headers)
        for _, _, headers, body in type(self).control_calls:
            self.assertNotIn(b"abcdef", body)
            self.assertEqual(headers["authorization"], "Bearer worker-secret")
            self.assertEqual(headers["x-worker-lease"], "lease-secret")

    def test_media_signed_input_and_receipt(self):
        client, lease = self.client("media"), self.lease("media")
        dst = BytesIO()
        self.assertEqual(client.download_input(lease, dst, max_bytes=10), 6)
        self.assertEqual(dst.getvalue(), b"abcdef")
        client.media_result(lease, WEBP)
        self.assertEqual(type(self).uploads, [WEBP])
        self.assertEqual(type(self).storage_calls[0][2]["if-match"], '"v1"')
        control = type(self).control_calls
        declarations = [json.loads(c[3]) for c in control if c[1].endswith("/result")]
        self.assertEqual([d["action"] for d in declarations], ["sign", "ack"])
        self.assertEqual(declarations[0]["digest"], hashlib.sha256(WEBP).hexdigest())
        self.assertEqual(lease.expires_at, 0)
        self.assert_isolated()

    def test_media_readback_is_required_when_checksum_is_missing(self):
        cls = type(self)
        cls.readback = True
        client, lease = self.client("media"), self.lease("media")
        cls.storage_data = b"x" * len(WEBP)
        with self.assertRaises(ProtocolError):
            client.media_result(lease, WEBP)
        self.assertEqual(len(cls.control_calls), 2)
        cls.storage_data = WEBP
        client.media_result(lease, WEBP)
        self.assertEqual(json.loads(cls.control_calls[-1][3])["verifiedEtag"], '"v1"')
        self.assert_isolated()

    def test_compression_signed_parts_and_verified_reread(self):
        client, lease = self.client("compression"), self.lease("compression")
        data = BytesIO()
        self.assertEqual(client.download_input(lease, data, max_bytes=6), 6)
        part = b"a" * (16 * 1024 * 1024)
        total = len(part) + 3
        client.compression_declare(lease, total, "image/jpeg", hashlib.sha256(part + b"def").hexdigest())
        self.assertEqual(client.compression_chunk(lease, part, 0, total), {"offset": str(len(part))})
        self.assertEqual(client.compression_chunk(lease, b"def", len(part), total), {"offset": str(total)})
        output = BytesIO()
        self.assertEqual(client.compression_verify(lease, output, max_bytes=6), 6)
        self.assertEqual(output.getvalue(), b"abcdef")
        actions = [json.loads(c[3])["action"] for c in type(self).control_calls if c[1].endswith("/direct")]
        self.assertEqual(actions, ["input", "part", "ack", "part", "ack", "verify"])
        self.assert_isolated()

    def test_expired_part_ticket_retries_direct_without_acknowledging_failure(self):
        cls = type(self)
        client, lease = self.client("compression"), self.lease("compression")
        cls.expired = True
        with self.assertRaises(ProtocolError):
            client.compression_chunk(lease, b"abc", 0, 3)
        actions = [json.loads(c[3])["action"] for c in cls.control_calls]
        self.assertEqual(actions, ["part"])
        self.assertEqual(cls.uploads, [])
        cls.expired = False
        self.assertEqual(client.compression_chunk(lease, b"abc", 0, 3), {"offset": "3"})
        actions = [json.loads(c[3])["action"] for c in cls.control_calls]
        self.assertEqual(actions, ["part", "part", "ack"])
        self.assert_isolated()

    def test_media_upload_failure_never_acknowledges_and_stale_is_terminal(self):
        cls = type(self)
        client, lease = self.client("media"), self.lease("media")
        cls.redirect = True
        with self.assertRaises(ProtocolError):
            client.media_result(lease, WEBP)
        declarations = [json.loads(c[3])["action"] for c in cls.control_calls if c[1].endswith("/result")]
        self.assertEqual(declarations, ["sign"])
        cls.redirect, cls.fail_ack = False, True
        with self.assertRaises(ApiError):
            client.media_result(lease, WEBP)
        with self.assertRaises(LeaseLost):
            client.media_result(lease, WEBP)
        self.assert_isolated()

    def test_ai_frames_validate_digest_and_refuse_redirect(self):
        cls = type(self)
        cls.storage_data = WEBP
        client, lease = self.client("ai"), self.lease("ai")
        self.assertEqual(client.frames(lease), [WEBP])
        self.assertEqual(client.input(lease, max_bytes=len(WEBP)), (WEBP, "image/webp"))
        cls.bad_digest = True
        with self.assertRaises(ProtocolError):
            client.frames(lease)
        cls.bad_digest = False
        cls.redirect = True
        before = len(cls.storage_calls)
        with self.assertRaises(ProtocolError):
            client.frames(lease)
        self.assertEqual(len(cls.storage_calls), before + 1)
        self.assert_isolated()

if __name__ == "__main__":
    unittest.main()
