import unittest
from unittest.mock import Mock, patch

from nine_drive_worker import PluginError, detection
from nine_drive_worker.runner import validate_result

try:
    import cv2
    import numpy as np
except ImportError:
    np = None


class OcrValidation(unittest.TestCase):
    def test_contract(self):
        line = {"text": "abc", "box": [0, 0, 1, 1], "score": .8}
        result = {"text": "abc", "lines": [line]}
        self.assertEqual(validate_result(result, "image.ocr"), result)
        for change in ({"box": [0, 1, 1, 1]}, {"score": float("nan")}, {"text": "xyz"}, {"extra": 1}):
            with self.assertRaises(PluginError):
                validate_result(dict(result, lines=[dict(line, **change)]), "image.ocr")


@unittest.skipIf(np is None, "requires detection dependencies")
class OcrInference(unittest.TestCase):
    def setUp(self):
        self.rgb = np.zeros((50, 100, 3), dtype=np.uint8)

    def test_confidence_excludes_blanks_and_repeats(self):
        runtime = Mock(ocr_chars=["", "A"])
        runtime.ocr_rec.run.return_value = [np.array([[[.1, .9], [.4, .6], [1, 0], [.3, .7]]])]
        text, score = detection._recognize_crop(runtime, self.rgb)
        self.assertEqual(text, "AA")
        self.assertAlmostEqual(score, .8)

    def run_lines(self, *values):
        box = np.array([[-1, 10], [75, 11], [74, 40], [1, 39]])
        with patch.object(detection, "_detect_text", return_value=[box] * len(values)), \
                patch.object(detection, "_crop_quad", return_value=self.rgb), \
                patch.object(detection, "_recognize_crop", side_effect=values):
            return validate_result(detection._run_ocr(None, self.rgb), "image.ocr")

    def test_filter_and_normalize(self):
        noise = [("abc", .59), ("...", .9), ("  ", .9)]
        self.assertEqual(self.run_lines(*noise), {"text": ""})
        result = self.run_lines(*noise, ("  東京  ", .8))
        self.assertEqual(result["lines"], [{"text": "東京", "score": .8, "box": [0, .2, .75, .8]}])

    def test_limits(self):
        self.assertEqual(len(self.run_lines(*[("A", .9)] * 257)["lines"]), 256)
        result = self.run_lines(("a" * 8189, .9), ("𐐀b", .9))
        self.assertEqual(result["text"], "a" * 8189 + "\n𐐀")
