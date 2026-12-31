import base64
import contextlib
from email.message import Message
import hashlib
import io
import ssl
from datetime import datetime, timedelta, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory
from threading import Event, Lock, Thread
import time
import unittest
from unittest.mock import Mock, patch
from urllib.error import HTTPError
from urllib.parse import parse_qs, urlsplit

from nine_drive_worker import client as worker_client
from nine_drive_worker import Job, PluginError, siglip
from nine_drive_worker.client import (InvalidPreview, StorageGenerationError, StorageUnavailable,
                                      _read_frames, MAX_FRAME_FETCH_CONCURRENCY, MAX_IMAGE, MAX_JSON)
from nine_drive_worker.input_policy import empty_result, should_skip_frame
from nine_drive_worker.host_budget import LeaseLost
from nine_drive_worker.runner import _infer_frames
from nine_drive_worker.client import ApiError, Client, Config, Credential, Grant, Lease, ProtocolError, WorkerError, parse_grants
from nine_drive_worker.credentials import enroll, open_credential
from nine_drive_worker.runner import LeaseKeeper, _describe_error, process_job, validate_result


WORKER = "9245ccdf-af3c-4d53-900a-84d3244b03f0"
JOB = "fb885c72-c2a9-4634-b26c-28606181e8ee"
PREFIX = "/api/worker/v2/ai"
WEBP = b"RIFF\x04\x00\x00\x00WEBP"
ROOT = Path(__file__).resolve().parents[1]
TEST_TAXONOMY = {
    "version": 1,
    "maxRoots": 12,
    "maxChildrenPerRoot": 4,
    "maxNodesPerImage": 64,
    "roots": [
        {"id": "animal", "label": "animal", "requiresChild": True, "children": [
            {"id": "dog", "label": "dog"}, {"id": "cat", "label": "cat"},
            {"id": "other_animal", "label": "other animal"},
        ]},
        {"id": "plant", "label": "plant", "requiresChild": False, "children": [
            {"id": "tree", "label": "tree"}, {"id": "other_plant", "label": "other plant"},
        ]},
        {"id": "other", "label": "other", "requiresChild": False, "terminal": True, "children": []},
    ],
}


def expiry(seconds):
    return (datetime.now(timezone.utc) + timedelta(seconds=seconds)).isoformat()


class FrameTests(unittest.TestCase):
    region = {'box': [0, 0, 1, 1], 'score': 0.8}

    def infer(self, task, *results):
        job = Job(JOB, task, 1, 'test-model', 'V1', 1, 'preview-384', 'image/webp', 1, TEST_TAXONOMY)
        return _infer_frames([WEBP] * len(results), job, Mock(side_effect=results))

    def test_limits(self):
        oversized = WEBP + bytes(MAX_IMAGE + 1 - len(WEBP))
        for mime, body in [('image/webp', oversized), ('application/json', bytes(MAX_JSON + 1)),
                           ('application/json', json.dumps({'frames': [base64.b64encode(x).decode()
                                                                       for x in (WEBP, oversized)]}).encode())]:
            response = Mock()
            response.headers.get_content_type.return_value = mime
            response.read.return_value = body
            with self.assertRaises(InvalidPreview):
                _read_frames(response)

    def test_caption_uses_first_frame(self):
        self.assertEqual(self.infer('image.caption', {'caption': 'first'}, AssertionError()), {'caption': 'first'})

    def test_objects(self):
        task = 'image.object_detection'
        item = {**self.region, 'label': 'dog'}
        self.assertEqual(self.infer(task, {'objects': [item]})['objects'], [{**item, 'frameIndex': 0}])
        result = self.infer(task, {'objects': [item, item]}, {'objects': [{**item, 'score': 1}]})['objects']
        self.assertEqual([x['frameIndex'] for x in result], [1, 0])
        self.assertEqual(result[0]['observations'], [
            {**self.region, 'frameIndex': 0}, {**self.region, 'frameIndex': 1, 'score': 1},
        ])
        self.assertNotIn('observations', result[1])
        for metadata in ({'frameIndex': 3}, {'observations': []}):
            with self.assertRaises(PluginError):
                self.infer(task, {'objects': [{**item, **metadata}]})

    def test_observations_after_cap(self):
        item = {**self.region, 'label': 'dog'}
        hit = {'box': [0, 0, 0.9, 1], 'score': 0.5}
        result = self.infer('image.object_detection', {'objects': [item] * 64},
                            {'objects': [{**item, **hit}]})['objects']
        self.assertEqual(result[0], {**item, 'frameIndex': 0, 'observations': [
            {**self.region, 'frameIndex': 0}, {**hit, 'frameIndex': 1},
        ]})
        self.assertEqual(result[1:], [{**item, 'frameIndex': 0}] * 63)

    def test_rejects_observations_above_representative_score(self):
        item = {**self.region, 'label': 'dog'}
        assembled = {'objects': [{**item, 'frameIndex': 0, 'observations': [
            {**self.region, 'frameIndex': 0}, {**self.region, 'frameIndex': 1, 'score': 1},
        ]}]}
        with patch('nine_drive_worker.runner.aggregate', return_value=assembled):
            with self.assertRaises(PluginError):
                self.infer('image.object_detection', {'objects': [item]}, {'objects': [item]})

    def test_ocr(self):
        def ocr(text):
            return {'text': text, 'lines': [{**self.region, 'text': text}]}
        result = self.infer('image.ocr', ocr('score 10'), ocr('score  10'), ocr('score 11'))
        self.assertEqual(result['text'], 'score 10\nscore 11')
        self.assertEqual([x['frameIndex'] for x in result['lines']], [0, 2])
        self.assertEqual(self.infer('image.ocr', ocr('a'))['lines'][0]['frameIndex'], 0)

    def test_hierarchy(self):
        def labels(child, score):
            return {'taxonomyVersion': 1, 'labels': [{'label': 'animal', 'score': score,
                    'children': [{'label': child, 'score': score}]}]}
        result = self.infer('image.classification', labels('cat', 0.5), labels('dog', 1),
                            {'taxonomyVersion': 1, 'labels': [{'label': 'other', 'score': 1}]})
        self.assertEqual(len(result['labels']), 1)
        self.assertEqual(result['labels'][0]['score'], 0.75)
        self.assertEqual([c['label'] for c in result['labels'][0]['children']], ['dog', 'cat'])

    def test_siglip_before_truncation(self):
        job = Job(JOB, 'image.classification', 1, siglip.MODEL_ID, siglip.MODEL_REVISION,
                  1, 'preview-384', 'image/webp', 1, TEST_TAXONOMY)
        scores = [([0, 0, 0], [[dog, cat, 0], [0, 0], []]) for dog, cat in [(1, .7), (0, .7)]]
        with patch.object(siglip, '_frame_scores', side_effect=scores):
            result = _infer_frames([WEBP, WEBP], job, siglip.process)
        best = result['labels'][0]['children'][0]
        self.assertEqual(best['label'], 'cat')
        self.assertAlmostEqual(best['score'], .7)
        weak = ([0, 0, 0], [[.002, .001, 0], [0, 0], []])
        with patch.object(siglip, '_frame_scores', return_value=weak):
            result = _infer_frames([WEBP, WEBP], job, siglip.process)
        self.assertAlmostEqual(result['labels'][0]['score'], .002)


class InputPolicyTests(unittest.TestCase):
    face_job = Job(JOB, 'face.analysis', 4, 'nine-drive/yunet-edgeface-s-gamma',
                   'yunet23mar-edgeface-s-gamma-v2', 1, 'preview-1536', 'image/webp')

    def test_face_bad_frames_complete_empty(self):
        plugin = Mock(side_effect=PluginError('INVALID_INPUT'))
        result = _infer_frames([WEBP, WEBP], self.face_job, plugin)
        self.assertEqual(result, {'faces': []})

    def test_face_zero_frames_complete_empty(self):
        result = _infer_frames([], self.face_job, Mock())
        self.assertEqual(result, {'faces': []})

    def test_non_face_bad_frame_stays_strict(self):
        job = Job(JOB, 'image.ocr', 1, 'test-model', 'V1', 1, 'preview-384', 'image/webp')
        plugin = Mock(side_effect=PluginError('INVALID_INPUT'))
        with self.assertRaises(PluginError):
            _infer_frames([WEBP], job, plugin)

    def test_policy_table(self):
        self.assertTrue(should_skip_frame('face.analysis', PluginError('INVALID_INPUT')))
        self.assertFalse(should_skip_frame('image.ocr', PluginError('INVALID_INPUT')))
        self.assertFalse(should_skip_frame('face.analysis', ValueError('x')))
        self.assertEqual(empty_result('face.analysis'), {'faces': []})
        self.assertIsNone(empty_result('image.ocr'))


class PreviewStorage(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_GET(self):
        if (not self.path.startswith('/frame?X-Amz-Signature=fixture')
                or self.headers.get('Authorization') or self.headers.get('X-Worker-Lease')):
            return self.send_error(403)
        if getattr(self.server, 'fail_once', None) is not None:
            status, self.server.fail_once = self.server.fail_once, None
            return self.send_error(status)
        if getattr(self.server, 'fail_status', None) is not None:
            return self.send_error(self.server.fail_status)
        expire_after = getattr(self.server, 'expire_after', None)
        if expire_after is not None:
            with self.server.first_lock:
                now = time.monotonic()
                if self.server.first_request is None:
                    self.server.first_request = now
                if now - self.server.first_request > expire_after:
                    return self.send_error(403)
        delay = getattr(self.server, 'delay', 0)
        if delay:
            time.sleep(delay)
        self.send_response(200)
        self.send_header('Content-Type', 'image/webp')
        self.send_header('Content-Length', str(len(WEBP)))
        self.end_headers()
        self.wfile.write(WEBP)


class MockApi(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def reply(self, status, data):
        body = data if isinstance(data, bytes) else json.dumps(data).encode()
        self.send_response(status)
        self.send_header("Content-Type", "image/webp" if isinstance(data, bytes) else "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        self.do_POST()

    def do_POST(self):
        path = self.path.removeprefix(PREFIX)
        length = int(self.headers.get("Content-Length", 0))
        payload = json.loads(self.rfile.read(length)) if length else None
        self.server.calls.append((path, self.headers.get("Authorization"), self.headers.get("X-Worker-Lease"), payload))
        if self.server.redirect and path == "/register":
            self.send_response(307)
            self.send_header("Location", "/must-not-follow")
            self.end_headers()
        elif path == "/register":
            self.reply(201, {"workerId": WORKER, "credential": "test-credential"})
        elif path == "/session":
            self.server.sessions += 1
            self.reply(200, {"workerId": WORKER, "accessToken": f"session-{self.server.sessions}", "expiresAt": expiry(900)})
        elif path == "/heartbeat":
            self.reply(200, {"status": "active"})
        elif path == "/taxonomy":
            self.reply(200, {"taxonomy": self.server.taxonomy})
        elif path == "/claim":
            job = {
                "id": JOB, "task": self.server.task, "schemaVersion": 4,
                "modelId": "test-model", "modelRevision": "V1", "attempt": 1,
                "leaseToken": "test-lease", "leaseExpiresAt": expiry(120),
                "input": {"type": "image", "rendition": self.server.rendition, "mimeType": "image/webp",
                          "url": "http://not-a-worker.invalid"},
            }
            if self.server.task == "image.classification":
                job["taxonomyVersion"] = 1
            self.reply(200, {"job": job})
        elif path == f"/jobs/{JOB}/input":
            if self.server.input_status != 200:
                self.reply(self.server.input_status, {"code": "LEASE_STALE"})
            elif self.headers.get("Authorization") == "Bearer session-1":
                self.reply(401, {"error": "sensitive upstream diagnostic"})
            else:
                self.server.accept = self.headers.get('Accept')
                self.reply(200, getattr(self.server, 'frames', {'frames': [self.server.item]}))
        elif path == f"/jobs/{JOB}/complete":
            self.reply(200, {"status": "completed"})
        elif path in (f"/jobs/{JOB}/cancel", f"/jobs/{JOB}/retry", f"/jobs/{JOB}/fail"):
            self.reply(200, {"status": "cancelled"})
        else:
            self.reply(404, {"error": "unexpected request"})


class WorkerTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        directory = TemporaryDirectory()
        cls.addClassCleanup(directory.cleanup)
        cert, key = (Path(directory.name) / name for name in ('cert.pem', 'key.pem'))
        subprocess.run(['openssl', 'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
                        '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost',
                        '-keyout', str(key), '-out', str(cert), '-days', '1'],
                       check=True, capture_output=True)
        tls = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        tls.load_cert_chain(cert, key)
        storage = ThreadingHTTPServer(('127.0.0.1', 0), PreviewStorage)
        storage.socket = tls.wrap_socket(storage.socket, server_side=True)
        storage.first_lock = Lock()
        cls.storage_server = storage
        thread = Thread(target=storage.serve_forever, daemon=True)
        thread.start()
        cls.addClassCleanup(storage.server_close)
        cls.addClassCleanup(thread.join)
        cls.addClassCleanup(storage.shutdown)
        env = patch.dict(os.environ, {'SSL_CERT_FILE': str(cert)})
        env.start()
        cls.addClassCleanup(env.stop)
        cls.item = {'url': f'https://localhost:{storage.server_port}/frame?X-Amz-Signature=fixture',
                    'bytes': len(WEBP), 'sha256': hashlib.sha256(WEBP).hexdigest(), 'mimeType': 'image/webp'}

    def setUp(self):
        self.server = ThreadingHTTPServer(("127.0.0.1", 0), MockApi)
        self.server.calls = []
        self.server.item = self.item
        self.server.sessions = 0
        self.server.redirect = False
        self.server.task = "image.classification"
        self.server.rendition = "preview-384"
        self.server.taxonomy = TEST_TAXONOMY
        self.server.input_status = 200
        self.storage_server.fail_once = None
        self.storage_server.fail_status = None
        self.storage_server.expire_after = None
        self.storage_server.first_request = None
        self.storage_server.delay = 0
        loop = Thread(target=self.server.serve_forever, daemon=True)
        loop.start()
        self.addCleanup(self.server.server_close)
        self.addCleanup(loop.join)
        self.addCleanup(self.server.shutdown)
        directory = TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.path = Path(directory.name) / "private" / "credential.json"
        self.url = f"http://127.0.0.1:{self.server.server_port}{PREFIX}"
        self.config = Config(self.url, (Grant("image.classification", "test-model", "V1"),))

    def cli(self, *args, token=None, allow_http="1"):
        env = {**os.environ, "PYTHONPATH": str(ROOT), "NINE_DRIVE_WORKER_URL": self.url,
               "NINE_DRIVE_ALLOW_HTTP": allow_http, "NINE_DRIVE_GRANTS": json.dumps(self.config.grant_payload), "NINE_DRIVE_CREDENTIAL_FILE": str(self.path)}
        return subprocess.run([sys.executable, "-m", "nine_drive_worker", *args], env=env,
                              input=token or "", capture_output=True, text=True, timeout=5)

    def test_register_and_process_with_session_refresh(self):
        registered = self.cli("register", token="one-time-token\n")
        self.assertEqual(registered.returncode, 0, registered.stderr)
        self.assertEqual(self.path.stat().st_mode & 0o777, 0o600)
        self.assertNotIn("one-time-token", self.path.read_text())
        result = self.cli("run", "--once", "--plugin", "synthetic")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout.strip(), "job completed")
        self.assertNotIn("sensitive upstream diagnostic", result.stdout + result.stderr)
        self.assertEqual(self.server.sessions, 2)
        self.assertEqual(self.server.calls[0], ("/register", None, None, {
            "enrollmentToken": "one-time-token", "protocolVersion": 2, "aiSchemaVersion": 4,
            "grants": self.config.grant_payload,
        }))
        self.assertIn(("/claim", "Bearer session-1", None, {"waitSeconds": 0}), self.server.calls)
        heartbeats = [call for call in self.server.calls if call[0] == "/heartbeat"]
        self.assertTrue(heartbeats)
        self.assertEqual(heartbeats[0][1:3], ("Bearer session-1", None))
        self.assertEqual(heartbeats[0][3]["protocolVersion"], 2)
        self.assertEqual(heartbeats[0][3]["aiSchemaVersion"], 4)
        self.assertIsInstance(heartbeats[0][3]["capabilities"].get("resources", {}), dict)
        self.assertEqual(self.server.calls[-1], (f"/jobs/{JOB}/complete", "Bearer session-2", "test-lease", {
            "schemaVersion": 4, "result": {"taxonomyVersion": 1, "labels": [{"label": "other", "score": 1.0}]},
        }))
        self.assertIn(("/taxonomy", "Bearer session-2", None, None), self.server.calls)

    def test_reject_http_without_opt_in_and_do_not_follow_redirects(self):
        result = self.cli("register", token="one-time-token\n", allow_http="0")
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(self.server.calls, [])
        self.server.redirect = True
        result = self.cli("register", token="one-time-token\n")
        self.assertNotEqual(result.returncode, 0)
        self.assertNotIn("one-time-token", result.stdout + result.stderr)
        self.assertEqual([call[0] for call in self.server.calls], ["/register"])
        self.assertFalse(self.path.exists())

    def test_frame_transport(self):
        client = Client(Config(self.url, (Grant('image.classification', 'test-model', 'V1'),)),
                        Credential(WORKER, 'test-credential'))
        lease = client.claim(0)
        encoded = self.item
        for count in (1, 2, 3, 4):
            self.server.frames = {'frames': [encoded] * count}
            self.assertEqual(client.frames(lease), [WEBP] * count)
            self.assertEqual(self.server.accept, 'application/json')
        for values in ([], [base64.b64encode(WEBP).decode()], [encoded] * 5, [encoded, '!!!'], [encoded, 'AAAA'], [encoded, 1]):
            self.server.frames = {'frames': values}
            with self.assertRaises(InvalidPreview):
                client.frames(lease)

    def test_storage_failures_stay_distinct_from_coordinator_lease_loss(self):
        client = Client(self.config, Credential(WORKER, "test-credential"))
        lease = client.claim(0)
        self.assertEqual(client.frames(lease), [WEBP])

        self.server.calls.clear()
        self.storage_server.fail_once = 503
        with self.assertRaises(StorageUnavailable) as caught:
            client.frames(lease)
        self.assertEqual(caught.exception.status, 503)
        self.assertEqual(len([c for c in self.server.calls if c[0] == f"/jobs/{JOB}/input"]), 1)

        self.server.calls.clear()
        self.storage_server.fail_once = 404
        self.assertEqual(client.frames(lease), [WEBP])
        self.assertEqual(len([c for c in self.server.calls if c[0] == f"/jobs/{JOB}/input"]), 2)

        self.storage_server.fail_status = 503
        with self.assertRaises(StorageUnavailable) as caught:
            client.frames(lease)
        self.assertEqual(caught.exception.status, 503)
        self.storage_server.fail_status = 409
        with self.assertRaises(StorageGenerationError) as caught:
            client.frames(lease)
        self.assertEqual(caught.exception.status, 409)

        for status in (404, 409, 503):
            self.storage_server.fail_once = None
            self.storage_server.fail_status = status
            lease = client.claim(0)
            self.server.calls.clear()
            self.assertEqual(process_job(client, lease, Mock()), "job failed")
            self.assertFalse(any(call[0].endswith("/complete") for call in self.server.calls))
            failures = [call[3] for call in self.server.calls if call[0] == f"/jobs/{JOB}/fail"]
            self.assertEqual(failures, [{"code": "TEMPORARY", "retryable": True}])
            input_calls = [call for call in self.server.calls if call[0] == f"/jobs/{JOB}/input"]
            self.assertIn(len(input_calls), (1, 2))

        self.storage_server.fail_status = None
        for status in (404, 409):
            self.server.input_status = status
            self.server.calls.clear()
            lease = client.claim(0)
            self.server.calls.clear()
            with self.assertRaises(ApiError) as caught:
                client.frames(lease)
            self.assertEqual(caught.exception.status, status)
            self.assertEqual(len([c for c in self.server.calls if c[0] == f"/jobs/{JOB}/input"]), 1)
            self.assertEqual(process_job(client, lease, Mock()), "lease lost")
            self.assertFalse(any(call[0].endswith("/fail") for call in self.server.calls))
        self.server.input_status = 200

    def test_frames_fetch_signed_urls_concurrently_before_expiry(self):
        client = Client(self.config, Credential(WORKER, "test-credential"))
        lease = client.claim(0)
        url = self.item['url']
        self.server.frames = {'frames': [self.item, {**self.item, 'url': url + '&frame=1'}]}
        self.storage_server.expire_after = 0.5
        self.storage_server.delay = 0.7
        started = time.monotonic()
        self.assertEqual(client.frames(lease), [WEBP, WEBP])
        self.assertLess(time.monotonic() - started, 1.5)

    def test_task_preview_rendition_is_passed_to_the_plugin(self):
        self.server.task = "image.ocr"
        client = Client(Config(self.url, (Grant("image.ocr", "test-model", "V1"),)),
                        Credential(WORKER, "test-credential"))
        # Accept both a legacy server's rendition and the newer high-detail one.
        for rendition in ("preview-384", "preview-1536"):
            self.server.rendition = rendition
            lease = client.claim(0)
            plugin = Mock(return_value={"text": "synthetic OCR"})
            self.assertEqual(process_job(client, lease, plugin), "job completed")
            plugin.assert_called_once_with(WEBP, lease.job)
            self.assertEqual(lease.job.rendition, rendition)
        self.server.rendition = "original"
        with self.assertRaises(ProtocolError):
            client.claim(0)

    def test_accepts_cancelled_release_and_failure(self):
        client = Client(self.config, Credential(WORKER, "test-credential"))
        lease = client.claim(0)
        client.release(lease)
        client.fail(lease, "TEMPORARY", True)

    def test_credential_binding_and_exclusive_use(self):
        enroll(Client(self.config), self.path, "one-time-token")
        with self.assertRaisesRegex(WorkerError, "refusing to overwrite"):
            enroll(Client(self.config), self.path, "one-time-token")
        with open_credential(self.path, self.config) as credential:
            self.assertNotIn("test-credential", repr(credential))
            with self.assertRaisesRegex(WorkerError, "already in use"), open_credential(self.path, self.config):
                self.fail("credential in use was accepted")
        with self.assertRaisesRegex(WorkerError, "different endpoint"), open_credential(
            self.path, Config(self.url + "/different", self.config.grants)
        ):
            self.fail("credential bound to a different endpoint was accepted")
        link = self.path.with_name("link")
        link.symlink_to(self.path)
        with self.assertRaises(WorkerError), open_credential(link, self.config):
            self.fail("credential symlink was accepted")
        self.path.chmod(0o644)
        with self.assertRaisesRegex(WorkerError, "private regular file"), open_credential(self.path, self.config):
            self.fail("insecure credential permissions were accepted")

    def test_lease_renews_while_plugin_is_running(self):
        client = Client(self.config, Credential(WORKER, "test-credential"))
        client.heartbeat()
        client.claim(0)
        lease = Lease(Job(JOB, "image.classification", 1, "test-model", "V1", 1, "preview-384", "image/webp", 1),
                      "test-lease", time.monotonic() + 120)
        plugin_started, renewed_during_plugin = Event(), Event()

        def renew(_):
            if plugin_started.is_set():
                renewed_during_plugin.set()
            return time.monotonic() + 120

        def plugin(preview, job):
            plugin_started.set()
            self.assertTrue(renewed_during_plugin.wait(2))
            self.assertEqual(preview, WEBP)
            self.assertFalse(hasattr(job, "lease_token"))
            self.assertEqual(job._taxonomy["version"], 1)
            return {"taxonomyVersion": 1, "labels": [{"label": "other", "score": 0}]}

        with patch.object(client, "renew", side_effect=renew), patch("nine_drive_worker.runner.RENEW_INTERVAL", 0.01):
            self.assertEqual(process_job(client, lease, plugin), "job completed")

    def test_result_validation(self):
        valid = {"taxonomyVersion": 1, "labels": [
            {"label": "animal", "score": 0.8, "children": [{"label": "cat", "score": 0.7}]},
        ]}
        self.assertEqual(validate_result(valid, "image.classification"), valid)
        flat = {"labels": [{"label": "tree", "score": 0.8}]}
        for bad in (
            flat,
            [], {"taxonomyVersion": 1, "labels": []},
            {"taxonomyVersion": 0, "labels": [{"label": "other", "score": 1}]},
            {"taxonomyVersion": 1, "labels": [{"label": "animal", "score": float("nan")}]},
            {"taxonomyVersion": 1, "labels": [{"label": "animal", "score": True}]},
            {"taxonomyVersion": 1, "labels": [{"label": "animal", "score": 1, "extra": 2}]},
            {"taxonomyVersion": 1, "labels": [{"label": "animal", "score": 1}, {"label": "Animal", "score": 0.8}]},
            {"taxonomyVersion": 1, "labels": [{"label": "animal", "score": 1,
                                                "children": [{"label": "cat", "score": 1}, {"label": "dog", "score": 1},
                                                             {"label": "bird", "score": 1}, {"label": "insect", "score": 1},
                                                             {"label": "other animal", "score": 1}]}]},
            {"taxonomyVersion": 1, "labels": [{"label": "animal", "score": 1,
                                                "children": [{"label": "cat", "score": 1}, {"label": "Cat", "score": 0.5}]}]},
            {"taxonomyVersion": 1, "labels": [{"label": "animal", "score": 1,
                                                "children": [{"label": "cat", "score": 1, "extra": 1}]}]},
        ):
            with self.subTest(result=bad), self.assertRaises(PluginError):
                validate_result(bad, "image.classification")

        job = Job(JOB, "image.classification", 1, "test-model", "V1", 1, "preview-384", "image/webp", 1,
                  _taxonomy=TEST_TAXONOMY)
        for good in (
            valid,
            {"taxonomyVersion": 1, "labels": [{"label": "animal", "score": 0.9,
                                                "children": [{"label": "other animal", "score": 0.5}]}]},
            {"taxonomyVersion": 1, "labels": [{"label": "other", "score": 1}]},
            {"taxonomyVersion": 1, "labels": [{"label": "plant", "score": 0.5}]},
        ):
            self.assertEqual(validate_result(good, "image.classification", job), good)
        for bad in (
            {"taxonomyVersion": 2, "labels": [{"label": "other", "score": 1}]},
            {"taxonomyVersion": 1, "labels": [{"label": "spaceship", "score": 1}]},
            {"taxonomyVersion": 1, "labels": [{"label": "animal", "score": 1}]},
            {"taxonomyVersion": 1, "labels": [{"label": "animal", "score": 1, "children": []}]},
            {"taxonomyVersion": 1, "labels": [{"label": "animal", "score": 1,
                                                "children": [{"label": "tree", "score": 1}]}]},
            {"taxonomyVersion": 1, "labels": [{"label": "other", "score": 1}, {"label": "plant", "score": 0.5}]},
        ):
            with self.subTest(result=bad), self.assertRaises(PluginError):
                validate_result(bad, "image.classification", job)
        pinned = Job(JOB, "image.classification", 1, "test-model", "V1", 1, "preview-384", "image/webp", 2)
        with self.assertRaises(PluginError):
            validate_result(valid, "image.classification", pinned)

    def test_task_specific_plugin_results(self):
        detection = {"box": [0, 0, 0.5, 1], "score": 0.7}
        for task, result in {
            "image.ocr": {"text": ""},
            "image.caption": {"caption": "test"},
            "image.object_detection": {"objects": [{**detection, "label": "test"}]},
        }.items():
            self.assertEqual(validate_result(result, task), result)
            with self.assertRaises(PluginError):
                validate_result({"labels": [{"label": "test", "score": 1}]}, task)

    def test_classification_attaches_catalog_and_rejects_semantic_mismatch(self):
        client = Client(self.config, Credential(WORKER, "test-credential"))
        lease = client.claim(0)
        seen = {}

        def plugin(preview, job):
            seen["doc"] = job._taxonomy
            return {"taxonomyVersion": 1, "labels": [
                {"label": "animal", "score": 0.9, "children": [{"label": "cat", "score": 0.8}]},
            ]}

        self.assertEqual(process_job(client, lease, plugin), "job completed")
        self.assertEqual(seen["doc"]["version"], 1)
        self.assertEqual(self.server.calls[-1][0], f"/jobs/{JOB}/complete")

        # Catalogue fetch is cached across jobs.
        taxonomy_calls = [call for call in self.server.calls if call[0] == "/taxonomy"]
        self.assertEqual(len(taxonomy_calls), 1)

        lease = client.claim(0)
        bad = Mock(return_value={"taxonomyVersion": 1, "labels": [{"label": "animal", "score": 0.9}]})
        self.assertEqual(process_job(client, lease, bad), "job failed")
        self.assertEqual(self.server.calls[-1][0], f"/jobs/{JOB}/fail")
        self.assertEqual(self.server.calls[-1][3], {"code": "INFERENCE_FAILED", "retryable": False})

    def test_taxonomy_validation_and_cache(self):
        client = Client(self.config, Credential(WORKER, "test-credential"))
        doc = client.taxonomy()
        self.assertEqual(doc, TEST_TAXONOMY)
        self.assertIs(client.taxonomy(), doc)
        self.assertIs(client.taxonomy_for(1), doc)
        self.assertEqual(len([call for call in self.server.calls if call[0] == "/taxonomy"]), 1)
        self.server.taxonomy = {**TEST_TAXONOMY, "version": 2}
        self.assertIs(client.taxonomy_for(1), doc)
        self.assertEqual(client.taxonomy_for(2)["version"], 2)
        self.assertEqual(client.taxonomy()["version"], 2)
        self.assertIsNone(client.taxonomy_for(3))
        self.server.taxonomy = {"version": 1, "roots": []}
        with self.assertRaises(ProtocolError):
            client.taxonomy(refresh=True)

    def test_exact_grant_set(self):
        grants = self.config.grant_payload + [{"task": "image.ocr", "modelId": "ocr", "modelRevision": "v2"}]
        self.assertEqual(parse_grants(json.dumps(grants)), parse_grants(json.dumps(grants[::-1])))
        for invalid in [[], ["image.classification"], grants * 2, [{**grants[0], "extra": 1}]]:
            with self.assertRaises(WorkerError):
                parse_grants(json.dumps(invalid))

    def test_lost_lease_discards_plugin_result(self):
        client = Mock()
        client.frames.return_value = [WEBP]
        client.renew.side_effect = ApiError(409)
        lease = Lease(Job(JOB, "image.classification", 1, "test-model", "V1", 1, "preview-384", "image/webp", 1),
                      "test-lease", time.monotonic() + 120)
        keeper = LeaseKeeper(client, lease)

        def plugin(preview, job):
            self.assertTrue(keeper._lost.wait(2))
            return {"taxonomyVersion": 1, "labels": [{"label": "other", "score": 0}]}

        with (patch("nine_drive_worker.runner.RENEW_INTERVAL", 0.01),
              patch("nine_drive_worker.runner.LeaseKeeper", return_value=keeper)):
            self.assertEqual(process_job(client, lease, plugin), "lease lost")
        client.complete.assert_not_called()

    def _failure_client(self, boom_message="boom"):
        secret_frame = b"RIFF-secret-frame-bytes-0123456789"
        client = Mock()
        client.frames.return_value = [secret_frame]
        client.renew.return_value = time.monotonic() + 120
        lease = Lease(Job(JOB, "image.classification", 1, "test-model", "V1", 1, "preview-384", "image/webp", 1),
                      "test-lease", time.monotonic() + 120)
        return client, lease, secret_frame

    def test_plugin_error_cause_logged_once_without_leaking_frame(self):
        client, lease, secret_frame = self._failure_client()

        def plugin(preview, job):
            raise ValueError("boom")

        stderr = io.StringIO()
        with contextlib.redirect_stderr(stderr):
            self.assertEqual(process_job(client, lease, plugin), "job failed")
        self.assertEqual(client.fail.call_args[0][1:], ("INFERENCE_FAILED", False))
        text = stderr.getvalue()
        self.assertEqual(len(text.strip().splitlines()), 1, text)
        self.assertIn("ValueError", text)
        self.assertIn("boom", text)
        self.assertIn("INFERENCE_FAILED", text)
        self.assertIn("image.classification", text)
        self.assertNotIn(repr(secret_frame), text)
        self.assertNotIn(base64.b64encode(secret_frame).decode(), text)
        self.assertNotIn("secret-frame", text)

    def test_chained_plugin_error_cause_is_logged_and_sanitized(self):
        client, lease, secret_frame = self._failure_client()

        def plugin(preview, job):
            try:
                raise ValueError("boom https://example.invalid/x?sig=leak token=hunter2\nsecond")
            except ValueError as error:
                raise PluginError("INFERENCE_FAILED") from error

        stderr = io.StringIO()
        with contextlib.redirect_stderr(stderr):
            self.assertEqual(process_job(client, lease, plugin), "job failed")
        self.assertEqual(client.fail.call_args[0][1:], ("INFERENCE_FAILED", False))
        text = stderr.getvalue()
        self.assertEqual(len(text.strip().splitlines()), 1, text)
        self.assertIn("ValueError", text)
        self.assertIn("boom", text)
        self.assertNotIn("https://", text)
        self.assertNotIn("hunter2", text)
        self.assertNotIn("sig=leak", text)
        self.assertNotIn(repr(secret_frame), text)
        self.assertNotIn(base64.b64encode(secret_frame).decode(), text)

    def test_describe_error_preserves_cause_chain(self):
        self.assertEqual(_describe_error(ValueError("boom")), "ValueError: boom")
        try:
            try:
                raise ValueError("boom")
            except ValueError as error:
                raise PluginError("INFERENCE_FAILED") from error
        except PluginError as error:
            self.assertIsInstance(error.__cause__, ValueError)
            self.assertEqual(_describe_error(error), "ValueError: boom")
        self.assertEqual(_describe_error(PluginError("TEMPORARY")), "")
        self.assertEqual(_describe_error(None), "")


class TrackedResponse:
    def __init__(self, opener, body=b'', *, delay=0, wait_event=None, on_start=None, fail=None):
        self.opener = opener
        self.body = body
        self.delay = delay
        self.wait_event = wait_event
        self.on_start = on_start
        self.fail = fail
        self.headers = Message()
        self.headers['Content-Type'] = 'image/webp'
        self.aborted = Event()
        self.closed = False

    def __enter__(self):
        return self

    def __exit__(self, *_error):
        self.close()

    def close(self):
        if self.closed:
            return
        self.closed = True
        self.aborted.set()
        self.opener.finished()

    def read(self, _amount):
        if self.on_start is not None:
            self.on_start()
        if self.wait_event is not None:
            self.wait_event.wait(5)
        if self.delay:
            time.sleep(self.delay)
        if self.fail is not None:
            raise self.fail
        return self.body


class TrackedOpener:
    def __init__(self, produce):
        self.produce = produce
        self.lock = Lock()
        self.calls = []
        self.active = 0
        self.max_active = 0

    def open(self, request, timeout=None):
        url = request.full_url
        with self.lock:
            self.calls.append(url)
            self.active += 1
            self.max_active = max(self.max_active, self.active)
        try:
            return self.produce(self, url, timeout)
        except BaseException:
            self.finished()
            raise

    def finished(self):
        with self.lock:
            self.active -= 1


def frame_index(url):
    return int(parse_qs(urlsplit(url).query)['frame'][0])


def manifest_response(items):
    raw = json.dumps({'frames': items}).encode()
    response = Mock()
    response.headers.get_content_type.return_value = 'application/json'
    response.read.return_value = raw
    return response


def make_frame(url, data):
    return {'url': url, 'bytes': len(data), 'sha256': hashlib.sha256(data).hexdigest(),
            'mimeType': 'image/webp'}


class FrameFetchLimitTests(unittest.TestCase):
    def wait_idle(self, predicate, timeout=3.0):
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            if predicate():
                return
            time.sleep(0.01)
        self.fail('frame fetch slots did not release')

    def frames(self, count, prefix='f'):
        items, bodies = [], {}
        for index in range(count):
            data = b'RIFF\x00\x00\x00\x00WEBP' + prefix.encode() + bytes([index]) * (index + 1)
            url = f'https://storage.example/{prefix}{index}?frame={index}&X-Amz-Signature=fixture'
            bodies[url] = data
            items.append(make_frame(url, data))
        return items, bodies

    def test_multi_frame_fetch_respects_shared_process_cap_and_order(self):
        items, bodies = self.frames(8)

        def produce(opener, url, _timeout):
            index = frame_index(url)
            return TrackedResponse(opener, bodies[url], delay=(7 - index) * 0.01)

        opener = TrackedOpener(produce)
        with patch('nine_drive_worker.client.build_opener', return_value=opener):
            result = _read_frames(manifest_response(items), max_frames=8, api_url='https://ono.example/api')
        self.assertEqual(result, [bodies[item['url']] for item in items])
        self.assertEqual(len(opener.calls), 8)
        self.assertLessEqual(opener.max_active, MAX_FRAME_FETCH_CONCURRENCY)
        self.assertGreaterEqual(opener.max_active, 2)
        self.wait_idle(lambda: worker_client._FRAME_FETCH_ACTIVE == 0 and opener.active == 0)

        left, left_bodies = self.frames(6, 'left')
        right, right_bodies = self.frames(6, 'right')
        all_bodies = {**left_bodies, **right_bodies}
        shared = TrackedOpener(lambda owner, url, _timeout: TrackedResponse(owner, all_bodies[url], delay=0.02))
        results, errors = {}, []

        def run(name, batch):
            try:
                results[name] = _read_frames(manifest_response(batch), max_frames=6, api_url='https://ono.example/api')
            except BaseException as error:
                errors.append(error)

        with patch('nine_drive_worker.client.build_opener', return_value=shared):
            threads = [Thread(target=run, args=('left', left)), Thread(target=run, args=('right', right))]
            for thread in threads:
                thread.start()
            for thread in threads:
                thread.join(timeout=5)
        self.assertEqual(errors, [])
        self.assertEqual(results['left'], [left_bodies[item['url']] for item in left])
        self.assertEqual(results['right'], [right_bodies[item['url']] for item in right])
        self.assertEqual(len(shared.calls), 12)
        self.assertLessEqual(shared.max_active, MAX_FRAME_FETCH_CONCURRENCY)
        self.wait_idle(lambda: worker_client._FRAME_FETCH_ACTIVE == 0 and shared.active == 0)

    def test_frame_failure_stops_queue_and_releases_slots(self):
        items, bodies = self.frames(8)
        blockers = [0]
        blockers_lock = Lock()
        blockers_started = Event()
        failure = HTTPError('https://storage.example/bad', 404, 'missing', Message(), io.BytesIO(b''))

        def started():
            with blockers_lock:
                blockers[0] += 1
                if blockers[0] >= 2:
                    blockers_started.set()

        def produce(opener, url, _timeout):
            index = frame_index(url)
            if index == 0 or index == 2:
                response = TrackedResponse(opener, bodies[url], wait_event=None, on_start=started)
                response.wait_event = response.aborted
                return response
            if index == 1:
                return TrackedResponse(opener, bodies[url], wait_event=blockers_started, fail=failure)
            raise AssertionError('speculative frame fetch')

        opener = TrackedOpener(produce)
        started_at = time.monotonic()
        with patch('nine_drive_worker.client.build_opener', return_value=opener):
            with self.assertRaises(StorageGenerationError):
                _read_frames(manifest_response(items), max_frames=8, api_url='https://ono.example/api')
        self.assertLess(time.monotonic() - started_at, 2.5)
        self.assertEqual(sorted(frame_index(url) for url in opener.calls), [0, 1, 2])
        self.wait_idle(lambda: worker_client._FRAME_FETCH_ACTIVE == 0 and opener.active == 0)

    def test_frame_cancellation_stops_queue_without_retries(self):
        items, bodies = self.frames(8)
        started_count = [0]
        started_lock = Lock()
        ready = Event()
        cancel = Event()

        def on_start():
            with started_lock:
                started_count[0] += 1
                if started_count[0] >= MAX_FRAME_FETCH_CONCURRENCY:
                    ready.set()

        def produce(opener, url, _timeout):
            response = TrackedResponse(opener, bodies[url], on_start=on_start)
            response.wait_event = response.aborted
            return response

        opener = TrackedOpener(produce)
        errors = []

        def run():
            try:
                _read_frames(manifest_response(items), max_frames=8, api_url='https://ono.example/api',
                             cancelled=cancel.is_set)
            except BaseException as error:
                errors.append(error)

        with patch('nine_drive_worker.client.build_opener', return_value=opener):
            thread = Thread(target=run)
            thread.start()
            self.assertTrue(ready.wait(2))
            cancel.set()
            thread.join(timeout=2)
        self.assertFalse(thread.is_alive())
        self.assertEqual(len(errors), 1)
        self.assertIsInstance(errors[0], LeaseLost)
        self.assertEqual(sorted(frame_index(url) for url in opener.calls), [0, 1, 2])
        self.wait_idle(lambda: worker_client._FRAME_FETCH_ACTIVE == 0 and opener.active == 0)

    def test_frame_deadline_aborts_active_and_stops_queue(self):
        items, bodies = self.frames(6)
        started = Event()

        def produce(opener, url, _timeout):
            response = TrackedResponse(opener, bodies[url], on_start=started.set)
            response.wait_event = response.aborted
            return response

        opener = TrackedOpener(produce)
        started_at = time.monotonic()
        deadline = time.monotonic() + 0.2
        with patch('nine_drive_worker.client.build_opener', return_value=opener):
            with self.assertRaises(LeaseLost):
                _read_frames(manifest_response(items), max_frames=6, api_url='https://ono.example/api',
                             deadline=deadline)
        self.assertLess(time.monotonic() - started_at, 1.5)
        self.assertTrue(started.is_set())
        self.assertEqual(len(opener.calls), MAX_FRAME_FETCH_CONCURRENCY)
        self.wait_idle(lambda: worker_client._FRAME_FETCH_ACTIVE == 0 and opener.active == 0)


if __name__ == "__main__":
    unittest.main()
