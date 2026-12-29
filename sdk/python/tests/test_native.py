from io import BytesIO
import json
from pathlib import Path
import time
import unittest
from unittest.mock import patch

from nine_drive_processing import (
    AI_TASKS, COMPRESSION_TASKS, MEDIA_TASKS, TASKS, LeaseLost,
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

    def test_compression_chunk_and_media_result(self):
        client = self.client("compression")
        lease = NativeLease({"id": "abc", "task": "image.compress"}, "private", time.monotonic() + 30)
        with patch.object(client, "_request", return_value=(200, b'{"offset":"3"}', {})) as request:
            client.compression_chunk(lease, b"abc", 0, 10)
            self.assertEqual(request.call_args.kwargs["headers"]["Content-Range"], "bytes 0-2/10")
        with self.assertRaises(ValidationError):
            client.compression_chunk(lease, b"abc", 9, 10)
        media = self.client("media")
        with patch.object(media, "_request", return_value=(204, b"", {})) as request:
            media.media_result(lease, b"webp")
            self.assertEqual(request.call_args.kwargs["headers"]["Content-Type"], "image/webp")
        self.assertEqual(lease.expires_at, 0)

    def test_reject_bad_ids_and_nonpositive_limits(self):
        client = self.client("media")
        lease = NativeLease({"id": "../bad"}, "private", time.monotonic() + 30)
        with self.assertRaises(ValidationError):
            client.renew(lease)
        with self.assertRaises(ValidationError):
            client.input(lease, max_bytes=0)


if __name__ == "__main__":
    unittest.main()
