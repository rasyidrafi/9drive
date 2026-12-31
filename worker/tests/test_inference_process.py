import multiprocessing
import os
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Event, Timer
import time
import unittest
from unittest.mock import Mock, patch

from nine_drive_worker import Job
from nine_drive_worker.client import Lease
from nine_drive_worker.host_budget import LeaseLost, host_slot
from nine_drive_worker.inference_process import InferenceProcess
from nine_drive_worker.runner import process_job


def plugin(preview, _job):
    if preview == b'hang':
        time.sleep(60)
    if preview == b'exit':
        os._exit(1)
    return {'text': str(os.getpid())}


_PLUGIN = 'test_inference_process:plugin'
_JOB = Job('job', 'image.ocr', 4, 'toy/ocr', 'test', 1, 'preview-1536', 'image/webp')


class InferenceProcessTest(unittest.TestCase):
    def test_timeout_reaps_plugin_and_releases_host_slot(self):
        with TemporaryDirectory() as directory, patch.dict(os.environ, {
            'WORKER_BUDGET_DIR': directory, 'WORKER_BUDGET_HEAVY_JOBS': '1',
        }), InferenceProcess(_PLUGIN, inference_seconds=2) as inference:
            lease = Lease(_JOB, 'secret', time.monotonic() + 120)
            client = Mock()
            client.frames.return_value = [b'work']
            self.assertEqual(process_job(client, lease, inference), 'job completed')
            pid = int(client.complete.call_args.args[1]['text'])
            self.assertNotEqual(pid, os.getpid())
            self.assertEqual(process_job(client, lease, inference), 'job completed')
            self.assertEqual(int(client.complete.call_args.args[1]['text']), pid)

            client.frames.return_value = [b'hang']
            client.complete.reset_mock()
            self.assertEqual(process_job(client, lease, inference), 'job failed')
            client.fail.assert_called_once_with(lease, 'TEMPORARY', True)
            client.complete.assert_not_called()
            self.assertNotIn(pid, [child.pid for child in multiprocessing.active_children()])
            self.assertFalse(list(Path(directory).iterdir()))

            client.frames.return_value = [b'work']
            self.assertEqual(process_job(client, lease, inference), 'job completed')
            self.assertNotEqual(int(client.complete.call_args.args[1]['text']), pid)

    def test_host_admission_wait_is_also_bounded(self):
        with TemporaryDirectory() as directory, patch.dict(os.environ, {
            'WORKER_BUDGET_DIR': directory, 'WORKER_BUDGET_HEAVY_JOBS': '1',
        }), host_slot(_JOB.task), InferenceProcess(_PLUGIN, admission_seconds=0.1) as inference:
            client = Mock()
            client.frames.return_value = [b'work']
            lease = Lease(_JOB, 'secret', time.monotonic() + 120)
            self.assertEqual(process_job(client, lease, inference), 'job failed')
            client.fail.assert_called_once_with(lease, 'TEMPORARY', True)
            client.complete.assert_not_called()
            self.assertFalse(list(Path(directory).glob('.wait-*.json')))

    def test_lease_loss_interrupts_active_inference(self):
        with InferenceProcess(_PLUGIN) as inference:
            inference.warmup()
            lost = Event()
            with inference.admit(lost.is_set):
                pid = int(inference.infer([b'work'], _JOB, lost.is_set)['text'])
                revoke = Timer(0.15, lost.set)
                revoke.start()
                try:
                    with self.assertRaises(LeaseLost):
                        inference.infer([b'hang'], _JOB, lost.is_set)
                finally:
                    revoke.cancel()
                    revoke.join()
            self.assertNotIn(pid, [child.pid for child in multiprocessing.active_children()])

    def test_child_crash_uses_the_existing_temporary_failure_path(self):
        with InferenceProcess(_PLUGIN) as inference:
            client = Mock()
            client.frames.return_value = [b'exit']
            lease = Lease(_JOB, 'secret', time.monotonic() + 120)
            self.assertEqual(process_job(client, lease, inference), 'job failed')
            client.fail.assert_called_once_with(lease, 'TEMPORARY', True)
            client.complete.assert_not_called()
