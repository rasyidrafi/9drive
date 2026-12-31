import hashlib
import json
import os
import ssl
import socket
import subprocess
import tempfile
import threading
import time
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from nine_drive_processing import Client, Config, Job, Lease, LeaseLost, ProtocolError, TransportError


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def handle_request(self):
        if self.command == "PUT" and getattr(self.server, "stall_put", False):
            self.server.stall_started.set()
            self.server.stall_release.wait(5)
            return
        n = int(self.headers.get("Content-Length", "0"))
        body = self.rfile.read(n)
        self.server.calls.append((self.command, self.path, dict(self.headers), body))
        if self.path.startswith("/object"):
            if getattr(self.server, "redirect", False):
                self.send_response(307)
                self.send_header("Location", "/redirected")
                self.send_header("Content-Length", "0")
                self.end_headers()
                return
            if self.command == "PUT":
                if self.server.upload is not None and self.headers.get("If-None-Match") == "*":
                    self.send_response(412)
                else:
                    self.server.upload = body
                    if self.server.lose_reply:
                        self.connection.shutdown(socket.SHUT_RDWR)
                        self.connection.close()
                        return
                    self.send_response(200)
                self.send_header("Content-Length", "0")
                self.end_headers()
                return
            data = self.server.upload if "readback" in self.path else b"abcdef"
            if getattr(self.server, "trickle", False):
                data = b"a" * 64
            content_etag = self.server.etag
            range_header = self.headers.get("Range")
            if range_header:
                start, end = map(int, range_header[6:].split("-"))
                data = data[start:end+1]
                self.send_response(206)
                self.send_header("Content-Range", getattr(self.server, "range_header", f"bytes {start}-{end}/6"))
            else:
                self.send_response(200)
            self.send_header("ETag", content_etag)
            if self.server.modified:
                self.send_header("Last-Modified", self.server.modified)
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            if getattr(self.server, "stall_readback", False) and "readback" in self.path:
                self.wfile.write(data[:1])
                self.server.stall_started.set()
                self.server.stall_release.wait(5)
            elif getattr(self.server, "trickle", False):
                try:
                    for byte in data:
                        self.wfile.write(bytes([byte]))
                        time.sleep(0.15)
                except OSError:
                    pass
            else:
                self.wfile.write(data)
            return
        if self.path.endswith("/input"):
            result = {"url": self.server.storage_url + "/object?X-Amz-Signature=example", "etag": '"version"'}
            if self.server.dated_digest:
                result = {"url": result["url"] + "&X-Amz-SignedHeaders=host%3Bif-unmodified-since",
                          "lastModified": "Wed, 01 Jan 2025 00:00:00 GMT", "sha256": self.server.dated_digest}
            status = 200
        else:
            payload = json.loads(body)
            if payload["action"] == "ack" and self.server.readback and "verifiedEtag" not in payload:
                result = {"url": self.server.storage_url + "/object/readback?X-Amz-Signature=example&X-Amz-SignedHeaders=host%3Bif-match",
                          "etag": '"version"'}
                if self.server.readback_sha256 is not None:
                    result["sha256"] = self.server.readback_sha256
                if self.server.readback_extra:
                    result.update(self.server.readback_extra)
                data = json.dumps(result).encode()
                self.send_response(202)
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)
                return
            if payload["action"] == "ack":
                self.send_response(204)
                self.end_headers()
                return
            headers = {"x-amz-meta-sha256": payload["digest"], "if-none-match": "*"}
            if getattr(self.server, "bad_headers", False):
                headers["Authorization"] = "forbidden"
            result = {"url": self.server.storage_url + "/object?X-Amz-Signature=example", "headers": headers}
            status = 200
        data = json.dumps(result).encode()
        self.send_response(status)
        self.send_header("X-9Drive-Input", "s3")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    do_GET = handle_request
    do_POST = handle_request
    do_PUT = handle_request


class DirectTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.temp = tempfile.TemporaryDirectory()
        key = str(Path(cls.temp.name) / "key.pem")
        cert = str(Path(cls.temp.name) / "cert.pem")
        subprocess.run(["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", key,
                        "-out", cert, "-days", "1", "-subj", "/CN=localhost",
                        "-addext", "subjectAltName=DNS:localhost"], check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        cls.old_cert = os.environ.get("SSL_CERT_FILE")
        os.environ["SSL_CERT_FILE"] = cert
        cls.storage = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        ctx.load_cert_chain(cert, key)
        cls.storage.socket = ctx.wrap_socket(cls.storage.socket, server_side=True)
        cls.control = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        cls.control.storage_url = f"https://localhost:{cls.storage.server_port}"
        for server in (cls.storage, cls.control):
            server.calls = []
            threading.Thread(target=server.serve_forever, daemon=True).start()

    @classmethod
    def tearDownClass(cls):
        for server in (cls.storage, cls.control):
            server.shutdown()
            server.server_close()
        if cls.old_cert is None:
            os.environ.pop("SSL_CERT_FILE", None)
        else:
            os.environ["SSL_CERT_FILE"] = cls.old_cert
        cls.temp.cleanup()

    def setUp(self):
        self.control.calls.clear()
        self.storage.calls.clear()
        self.storage.redirect = False
        self.storage.lose_reply = False
        self.storage.stall_put = False
        self.storage.stall_readback = False
        self.storage.trickle = False
        self.storage.stall_started = threading.Event()
        self.storage.stall_release = threading.Event()
        self.storage.upload = None
        self.storage.etag = '"version"'
        self.control.readback = False
        self.control.readback_sha256 = None
        self.control.readback_extra = None
        self.storage.modified = None
        self.control.dated_digest = None
        self.storage.range_header = "bytes 1-3/6"
        self.control.bad_headers = False
        self.client = Client(Config(f"http://127.0.0.1:{self.control.server_port}/api", "worker-secret", True))
        self.lease = Lease(Job("job", "image.rendition", {}, 6), "lease-secret", time.monotonic() + 120)

    def test_dated_source_needs_the_correct_digest_and_last_modified(self):
        self.control.dated_digest = hashlib.sha256(b"abcdef").hexdigest()
        self.storage.modified = "Wed, 01 Jan 2025 00:00:00 GMT"
        self.storage.etag = '""'
        self.assertEqual(b"".join(self.client.stream_input(self.lease)), b"abcdef")
        headers = self.storage.calls[0][2]
        self.assertEqual(headers["If-Unmodified-Since"], self.storage.modified)
        self.assertNotIn("If-Match", headers)
        self.control.dated_digest = "a" * 64
        with self.assertRaises(ProtocolError):
            b"".join(self.client.stream_input(self.lease))
        self.control.dated_digest = hashlib.sha256(b"abcdef").hexdigest()
        self.storage.modified = "Thu, 02 Jan 2025 00:00:00 GMT"
        with self.assertRaises(ProtocolError):
            b"".join(self.client.stream_input(self.lease))

    def test_direct_whole_range_and_output(self):
        self.assertEqual(b"".join(self.client.stream_input(self.lease)), b"abcdef")
        range_lease = Lease(Job("job", "ai.preview", {"inputMode": "range", "sizeBytes": 6}, 6), "lease-secret", time.monotonic() + 120)
        self.assertEqual(self.client.range_input(range_lease).read(1, 3), b"bcd")
        self.client.upload_output(self.lease, "out.webp", [b"ab", b"cd"], content_length=4)
        self.assertEqual(self.storage.upload, b"abcd")
        declarations = [json.loads(call[3]) for call in self.control.calls if call[0] == "POST"]
        self.assertEqual([d["action"] for d in declarations], ["sign", "ack"])
        self.assertEqual(declarations[0]["digest"], hashlib.sha256(b"abcd").hexdigest())
        for _, _, headers, body in self.storage.calls:
            self.assertNotIn("Authorization", headers)
            self.assertNotIn("X-Worker-Lease", headers)
        self.assertEqual(self.storage.calls[0][2]["If-Match"], '"version"')
        self.assertEqual(self.storage.calls[1][2]["Range"], "bytes=1-3")
        self.assertTrue(all(b"abcd" not in call[3] for call in self.control.calls))

    def test_strong_readback_accepts_old_and_digest_bound_ticket_variants(self):
        self.control.readback = True
        self.storage.upload = None
        self.client.upload_output(self.lease, "out.webp", b"abcd")
        self.assertEqual([call[0] for call in self.storage.calls], ["PUT", "GET"])
        self.assertEqual(json.loads(self.control.calls[-1][3])["verifiedEtag"], '"version"')

        self.control.readback_sha256 = hashlib.sha256(b"abcd").hexdigest()
        self.control.calls.clear()
        self.storage.calls.clear()
        self.storage.upload = None
        self.client.upload_output(self.lease, "out.webp", b"abcd")
        self.assertEqual([call[0] for call in self.storage.calls], ["PUT", "GET"])
        self.assertEqual(json.loads(self.control.calls[-1][3])["verifiedEtag"], '"version"')

        for shas in ("0" * 64, self.control.readback_sha256.upper()):
            self.control.calls.clear()
            self.storage.calls.clear()
            self.storage.upload = None
            self.control.readback_sha256 = shas
            with self.assertRaises(ProtocolError):
                self.client.upload_output(self.lease, "out.webp", b"abcd")
            self.assertEqual([call[0] for call in self.storage.calls], ["PUT"])
            self.assertNotIn("verifiedEtag", json.loads(self.control.calls[-1][3]))

        self.control.calls.clear()
        self.storage.calls.clear()
        self.storage.upload = None
        self.control.readback_sha256 = hashlib.sha256(b"abcd").hexdigest()
        self.control.readback_extra = {"extra": 1}
        with self.assertRaises(ProtocolError):
            self.client.upload_output(self.lease, "out.webp", b"abcd")
        self.assertEqual([call[0] for call in self.storage.calls], ["PUT"])

        self.control.calls.clear()
        self.storage.calls.clear()
        self.storage.upload = b"abce"
        self.control.readback_extra = None
        with self.assertRaises(ProtocolError):
            self.client.upload_output(self.lease, "out.webp", b"abcd")
        self.assertEqual([call[0] for call in self.storage.calls], ["PUT", "GET"])
        self.assertNotIn("verifiedEtag", json.loads(self.control.calls[-1][3]))

    def test_lost_write_reply_is_reconciled_only_after_verified_readback(self):
        self.control.readback = True
        self.storage.lose_reply = True
        with self.assertRaises(TransportError):
            self.client.upload_output(self.lease, "out.webp", b"abcd")
        self.assertEqual(self.storage.upload, b"abcd")
        self.client.upload_output(self.lease, "out.webp", b"abcd")
        self.assertEqual([call[0] for call in self.storage.calls], ["PUT", "PUT", "GET"])
        self.assertEqual(json.loads(self.control.calls[-1][3])["verifiedEtag"], '"version"')
        self.assertEqual(self.storage.calls[-1][2]["If-Match"], '"version"')
        self.assertNotIn("Authorization", self.storage.calls[-1][2])
        for incorrect in [b"abce", b"abc"]:
            self.storage.upload = incorrect
            with self.assertRaises(ProtocolError):
                self.client.upload_output(self.lease, "out.webp", b"abcd")
            self.assertNotIn("verifiedEtag", json.loads(self.control.calls[-1][3]))
        self.storage.upload = b"abcd"
        self.storage.etag = '"different"'
        with self.assertRaises(ProtocolError):
            self.client.upload_output(self.lease, "out.webp", b"abcd")

    def test_storage_requires_https(self):
        self.control.storage_url = "http://localhost:1"
        try:
            with self.assertRaises(ProtocolError):
                list(self.client.stream_input(self.lease))
        finally:
            self.control.storage_url = f"https://localhost:{self.storage.server_port}"

    def test_redirect_and_wrong_length_are_rejected(self):
        self.storage.redirect = True
        with self.assertRaises(ProtocolError):
            list(self.client.stream_input(self.lease))
        self.assertEqual(len(self.storage.calls), 1)
        self.storage.redirect = False
        self.storage.lose_reply = False
        self.storage.upload = None
        self.storage.etag = '"version"'
        self.control.readback = False
        self.storage.modified = None
        self.control.dated_digest = None
        self.lease.job = Job("job", "image.rendition", {}, 7)
        with self.assertRaises(ProtocolError):
            list(self.client.stream_input(self.lease))

    def test_input_stops_when_lease_changes(self):
        with self.client.open_input(self.lease) as response:
            chunks = response.iter_bytes(2)
            self.assertEqual(next(chunks), b"ab")
            self.lease.token = "different-lease"
            with self.assertRaises(LeaseLost):
                next(chunks)

    def test_trickling_input_cannot_extend_absolute_deadline(self):
        self.storage.trickle = True
        self.lease.job = Job("job", "image.rendition", {}, 64)
        started = time.monotonic()
        with self.assertRaises(TransportError):
            list(self.client.stream_input(self.lease, timeout=0.4))
        self.assertLess(time.monotonic() - started, 1.75)

    def assert_revocation_interrupts(self, action):
        errors = []
        def run():
            try:
                action()
            except Exception as error:
                errors.append(error)
        thread = threading.Thread(target=run, daemon=True)
        thread.start()
        try:
            self.assertTrue(self.storage.stall_started.wait(2))
            time.sleep(0.05)
            self.lease.expires_at = time.monotonic()
            thread.join(timeout=2)
            self.assertFalse(thread.is_alive())
            self.assertEqual(len(errors), 1)
            self.assertIsInstance(errors[0], LeaseLost)
            self.assertFalse(any("verifiedEtag" in json.loads(call[3]) for call in self.control.calls))
        finally:
            self.storage.stall_release.set()

    def test_expiry_interrupts_blocked_storage_put(self):
        self.storage.stall_put = True
        self.assert_revocation_interrupts(
            lambda: self.client.upload_output(self.lease, "out.webp", bytes(16 * 1024**2)),
        )
        self.assertEqual([json.loads(call[3])["action"] for call in self.control.calls], ["sign"])

    def test_expiry_interrupts_blocked_verification_readback(self):
        self.control.readback = True
        self.storage.stall_readback = True
        self.assert_revocation_interrupts(lambda: self.client.upload_output(self.lease, "out.webp", b"abcd"))
        self.assertEqual([json.loads(call[3])["action"] for call in self.control.calls], ["sign", "ack"])

    def test_range_binding_and_unsafe_signed_headers(self):
        self.storage.range_header = "bytes 0-2/6"
        lease = Lease(Job("job", "ai.preview", {"inputMode": "range", "sizeBytes": 6}, 6), "lease-secret", time.monotonic() + 120)
        with self.assertRaises(ProtocolError):
            self.client.range_input(lease).read(1, 3)
        self.control.bad_headers = True
        before = len(self.storage.calls)
        with self.assertRaises(ProtocolError):
            self.client.upload_output(self.lease, "out.webp", b"abc")
        self.assertEqual(len(self.storage.calls), before)
        declarations = [json.loads(c[3])["action"] for c in self.control.calls if c[0] == "POST"]
        self.assertEqual(declarations, ["sign"])


if __name__ == "__main__":
    unittest.main()
