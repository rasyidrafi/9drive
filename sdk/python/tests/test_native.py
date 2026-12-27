import time
import unittest
from unittest.mock import patch

from nine_drive_processing import (
    AI_TASKS, COMPRESSION_TASKS, MEDIA_TASKS, TASKS, LeaseLost,
    NativeClient, NativeLease, ProtocolError, ValidationError,
)


class NativeTests(unittest.TestCase):
    def client(self, namespace):
        return NativeClient("https://example.test/api/worker/v2/" + namespace, "secret", namespace)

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
                with patch.object(client, "_json", return_value={"job": {"id": "abc", "task": task, "leaseToken": "private"}}):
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
            client.heartbeat({})
            request.assert_called_with("POST", "/heartbeat", {"protocolVersion": 2, "capabilities": {}})
            client.action(lease, "complete", {"schemaVersion": 2, "result": {"text": ""}})
            self.assertEqual(request.call_args.args[1], "/jobs/abc/complete")
        with self.assertRaises(LeaseLost):
            client.renew(lease)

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
