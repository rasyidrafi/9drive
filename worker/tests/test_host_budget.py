import os
import tempfile
import threading
import time
import unittest
from unittest.mock import patch

from nine_drive_worker.host_budget import LeaseLost, host_slot


class HostBudgetTests(unittest.TestCase):
    def test_waiter_cancels_on_lost_lease_and_cleans_up(self):
        with tempfile.TemporaryDirectory() as directory, patch.dict(os.environ, {
            "WORKER_BUDGET_DIR": directory, "WORKER_BUDGET_CPU": "1",
            "WORKER_BUDGET_STALE_MS": "300", "WORKER_BUDGET_POLL_MS": "5",
        }, clear=True):
            lost = threading.Event()
            result = []
            def wait():
                try:
                    with host_slot("image.classification", lost=lost.is_set):
                        result.append("admitted")
                except LeaseLost:
                    result.append("lost")
            with host_slot("image.classification"):
                thread = threading.Thread(target=wait)
                thread.start()
                deadline = time.monotonic() + 2
                while not any(name.startswith(".wait-") for name in os.listdir(directory)):
                    self.assertLess(time.monotonic(), deadline)
                    time.sleep(.005)
                lost.set()
                thread.join(2)
                self.assertFalse(thread.is_alive())
                self.assertEqual(result, ["lost"])
            self.assertFalse(any(name.startswith((".slot-", ".wait-")) for name in os.listdir(directory)))

    def test_unsatisfiable_gpu_is_rejected(self):
        with tempfile.TemporaryDirectory() as directory, patch.dict(os.environ, {
            "WORKER_BUDGET_DIR": directory, "WORKER_BUDGET_GPU_MEMORY_MB": "512"
        }, clear=True):
            with self.assertRaises(ValueError):
                with host_slot("face.analysis"):
                    self.fail("must not acquire")
