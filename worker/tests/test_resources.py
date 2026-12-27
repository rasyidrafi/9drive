import unittest
from unittest.mock import patch

from nine_drive_worker.resources import ResourceReporter


class ResourceReporterTests(unittest.TestCase):
    def test_reports_cpu_delta_and_memory(self):
        with patch("nine_drive_worker.resources._cpu", side_effect=[(100, 40), (200, 65)]), \
             patch("nine_drive_worker.resources._memory", return_value=(1000, 2000)), \
             patch("nine_drive_worker.resources.socket.gethostname", return_value="worker"):
            reporter = ResourceReporter()
            self.assertEqual(reporter.sample(), {
                "cpuPercent": 75, "memoryBytes": 1000,
                "memoryLimitBytes": 2000, "hostId": "worker",
            })

    def test_unavailable_metrics_are_omitted(self):
        with patch("nine_drive_worker.resources._cpu", return_value=None), \
             patch("nine_drive_worker.resources._memory", return_value=(None, None)), \
             patch("nine_drive_worker.resources.socket.gethostname", side_effect=OSError):
            self.assertEqual(ResourceReporter().sample(), {})
