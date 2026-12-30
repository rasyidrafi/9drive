"""Tests for the optional PP-OCRv6 Small + RTMDet-S CPU plugin and downloader.

The downloader and dispatch/validation tests run with the stdlib-only SDK and
no model files. Real inference tests skip cleanly unless the pinned models and
optional inference dependencies are installed in the current interpreter.
"""
from __future__ import annotations

import hashlib
import importlib.util
import io
import os
from pathlib import Path
import re
import sys
import tempfile
import unittest
from unittest import mock

HERE = Path(__file__).resolve().parent
WORKER = HERE.parent
if str(WORKER) not in sys.path:
    sys.path.insert(0, str(WORKER))

from nine_drive_worker import Job, PluginError  # noqa: E402
from nine_drive_worker import detection  # noqa: E402
from nine_drive_worker.runner import validate_result  # noqa: E402

_DOWNLOAD_SPEC = importlib.util.spec_from_file_location(
    "download_detection", WORKER / "scripts" / "download_detection.py")
assert _DOWNLOAD_SPEC and _DOWNLOAD_SPEC.loader
download_detection = importlib.util.module_from_spec(_DOWNLOAD_SPEC)
_DOWNLOAD_SPEC.loader.exec_module(download_detection)

FIXTURE = WORKER / "examples" / "real_models" / "fixture"
TEXT_PREVIEW = FIXTURE / "text-preview-384.webp"
CAT_PREVIEW = FIXTURE / "cat-preview-384.webp"


def _job(task="image.ocr", model_id=None,
         model_revision=detection.MODEL_REVISION):
    if model_id is None:
        model_id = (detection.DETECTION_MODEL_ID
                    if task == "image.object_detection"
                    else detection.OCR_MODEL_ID)
    return Job(
        id="test-job", task=task, schema_version=1, model_id=model_id,
        model_revision=model_revision, attempt=1,
        rendition="preview-1536" if task == "image.ocr" else "preview-384",
        mime_type="image/webp",
    )


def _have_inference_deps():
    try:
        import cv2  # noqa: F401
        import numpy  # noqa: F401
        import onnxruntime  # noqa: F401
        import pyclipper  # noqa: F401
        from PIL import Image  # noqa: F401
        return True
    except Exception:
        return False


def _have_models():
    directory = detection.models_dir()
    return all((directory / relative).is_file() for relative in detection.REQUIRED_FILES)


class DispatchAndValidationTests(unittest.TestCase):
    def test_rejects_other_grants_before_loading_anything(self):
        cases = (
            _job(task="image.ocr", model_id=detection.DETECTION_MODEL_ID),
            _job(task="image.object_detection", model_id=detection.OCR_MODEL_ID),
            _job(task="image.ocr", model_revision="cpu-v2"),
            _job(task="image.object_detection", model_revision="cpu-v2"),
            _job(task="image.caption"),
        )
        for job in cases:
            with self.subTest(job=job), self.assertRaises(PluginError) as ctx:
                detection.run(job, b"")
            self.assertEqual(ctx.exception.code, "UNSUPPORTED")

    def test_empty_or_non_image_input_is_invalid_input(self):
        for job in (_job(), _job(task="image.object_detection")):
            for bad in (b"", "not bytes", bytearray(b"x"), b"not an image"):
                with self.subTest(task=job.task, bad=type(bad).__name__), \
                        self.assertRaises(PluginError) as ctx:
                    detection.run(job, bad)
                self.assertEqual(ctx.exception.code, "INVALID_INPUT")

    def test_model_directory_resolution(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            with mock.patch.dict(os.environ, {"NINE_MODELS": str(root / "models")}, clear=True):
                self.assertEqual(detection.models_dir(), root / "models" / "detection")
                self.assertEqual(
                    download_detection.default_models_dir(),
                    root / "models" / "detection",
                )
            with mock.patch.dict(os.environ, {"HOME": str(root)}, clear=True):
                expected = root / ".local" / "share" / "9drive" / "models" / "detection"
                self.assertEqual(detection.models_dir(), expected)
                self.assertEqual(download_detection.default_models_dir(), expected)

    @unittest.skipUnless(TEXT_PREVIEW.is_file() and CAT_PREVIEW.is_file(),
                         "preview fixtures unavailable")
    def test_missing_models_are_temporary(self):
        with tempfile.TemporaryDirectory() as temporary:
            try:
                with mock.patch.dict(os.environ, {"NINE_MODELS": temporary}):
                    for job, preview in (
                        (_job(), TEXT_PREVIEW.read_bytes()),
                        (_job(task="image.object_detection"), CAT_PREVIEW.read_bytes()),
                    ):
                        with self.subTest(task=job.task), self.assertRaises(PluginError) as ctx:
                            detection.run(job, preview)
                        self.assertEqual(ctx.exception.code, "TEMPORARY")
            finally:
                detection._reset_runtime()

    def test_inference_failure_preserves_cause(self):
        with mock.patch("nine_drive_worker.detection._decode_preview",
                        return_value=object()), \
                mock.patch("nine_drive_worker.detection._get_runtime",
                           return_value=object()), \
                mock.patch("nine_drive_worker.detection._run_ocr",
                           side_effect=ValueError("boom")):
            with self.assertRaises(PluginError) as ctx:
                detection.run(_job(), b"RIFF\x04\x00\x00\x00WEBP")
            self.assertEqual(ctx.exception.code, "INFERENCE_FAILED")
            self.assertIsInstance(ctx.exception.__cause__, ValueError)
            self.assertEqual(str(ctx.exception.__cause__), "boom")
            self.assertTrue(ctx.exception.__suppress_context__)


class DownloaderTests(unittest.TestCase):
    def test_pinned_manifest_and_requirements(self):
        required = {entry[0] for entry in download_detection.FILES}
        self.assertEqual(required, set(detection.REQUIRED_FILES))
        revisions = (
            download_detection.DET_REVISION,
            download_detection.REC_REVISION,
            download_detection.PADDLEOCR_REVISION,
            download_detection.RTMDET_REVISION,
        )
        for relative, url, sha256, size in download_detection.FILES:
            self.assertTrue(url.startswith("https://"))
            self.assertTrue(any(revision in url for revision in revisions))
            self.assertRegex(sha256, r"^[0-9a-f]{64}$")
            self.assertIsInstance(size, int)
            self.assertGreater(size, 0)
        self.assertTrue(any("PP-OCRv6_small_det_onnx" in entry[1]
                            for entry in download_detection.FILES))
        self.assertTrue(any("PP-OCRv6_small_rec_onnx" in entry[1]
                            for entry in download_detection.FILES))
        self.assertTrue(any("RTMDet-ONNX" in entry[1]
                            for entry in download_detection.FILES))
        for name in ("DET_REVISION", "REC_REVISION", "PADDLEOCR_REVISION",
                     "RTMDET_REVISION"):
            self.assertRegex(getattr(download_detection, name), r"^[0-9a-f]{40}$")
        models = {(item["task"], item["modelId"], item["modelRevision"])
                  for item in download_detection.MODELS}
        self.assertEqual(models, {
            ("image.ocr", "paddleocr/PP-OCRv6_small", "cpu-v1"),
            ("image.object_detection", "openmmlab/rtmdet-s", "cpu-v1"),
        })

        requirements = (WORKER / "requirements-detection.txt").read_text(encoding="utf-8")
        self.assertNotIn("torch", requirements.lower())
        self.assertNotIn("paddle", requirements.lower())
        packages = {}
        for line in requirements.splitlines():
            line = line.strip()
            if line and not line.startswith("#"):
                name, version = line.split("==", 1)
                packages[name] = version
        self.assertEqual(packages, {
            "onnxruntime": "1.32.0",
            "numpy": "2.5.5",
            "pillow": "13.0.0",
            "opencv-python-headless": "5.1.0.95",
            "pyclipper": "1.4.0",
        })

    def test_download_file_verifies_hash_and_size_atomically(self):
        payload = b"pinned-model-bytes"
        sha256 = hashlib.sha256(payload).hexdigest()
        calls = []

        def opener(request, timeout=600):
            calls.append((request.full_url, timeout))
            response = io.BytesIO(payload)
            response.__enter__ = lambda: response
            response.__exit__ = lambda *args: response.close()
            return response

        with tempfile.TemporaryDirectory() as temporary:
            destination = Path(temporary) / "nested" / "model.bin"
            download_detection.download_file(
                "https://example.invalid/model.bin", destination,
                sha256, len(payload), opener=opener,
            )
            self.assertEqual(destination.read_bytes(), payload)
            self.assertFalse(destination.with_name("model.bin.part").exists())
            self.assertEqual(calls[0][0], "https://example.invalid/model.bin")

    def test_download_file_rejects_mismatch_and_leaves_no_partial(self):
        payload = b"pinned-model-bytes"

        class Response(io.BytesIO):
            def __enter__(self):
                return self

            def __exit__(self, *args):
                self.close()

        def opener(request, timeout=600):
            return Response(payload)

        with tempfile.TemporaryDirectory() as temporary:
            destination = Path(temporary) / "model.bin"
            with self.assertRaises(download_detection.DownloadError):
                download_detection.download_file(
                    "https://example.invalid/model.bin", destination,
                    "0" * 64, len(payload), opener=opener,
                )
            self.assertFalse(destination.exists())
            self.assertFalse(destination.with_name("model.bin.part").exists())
            with self.assertRaises(download_detection.DownloadError):
                download_detection.download_file(
                    "https://example.invalid/model.bin", destination,
                    hashlib.sha256(payload).hexdigest(), len(payload) + 1,
                    opener=opener,
                )
            self.assertFalse(destination.exists())

    def test_download_all_skips_verified_files_and_writes_manifest(self):
        payload = b"small-pinned-file"
        sha256 = hashlib.sha256(payload).hexdigest()
        files = (("tiny.bin", "https://example.invalid/tiny.bin", sha256, len(payload)),)
        calls = []

        class Response(io.BytesIO):
            def __enter__(self):
                return self

            def __exit__(self, *args):
                self.close()

        def opener(request, timeout=600):
            calls.append(request.full_url)
            return Response(payload)

        def must_not_download(request, timeout=600):
            raise AssertionError("verified file should not be downloaded again")

        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            manifest = download_detection.download_all(root, files=files, opener=opener)
            self.assertEqual(calls, ["https://example.invalid/tiny.bin"])
            self.assertEqual(manifest["models"], [dict(item) for item in download_detection.MODELS])
            self.assertEqual(manifest["files"][0]["sha256"], sha256)
            on_disk = __import__("json").loads((root / "manifest.json").read_text())
            self.assertEqual(on_disk, manifest)
            calls.clear()
            second = download_detection.download_all(root, files=files, opener=must_not_download)
            self.assertEqual(calls, [])
            self.assertEqual(second, manifest)


@unittest.skipUnless(_have_inference_deps() and _have_models()
                     and TEXT_PREVIEW.is_file() and CAT_PREVIEW.is_file(),
                     "PP-OCRv6/RTMDet models or inference dependencies are not available")
class RealSmokeTests(unittest.TestCase):
    def test_ocr_reads_text_fixture_and_validates(self):
        job = _job()
        preview = TEXT_PREVIEW.read_bytes()
        result = detection.run(job, preview)
        self.assertEqual(set(result), {"text", "lines"})
        self.assertIsInstance(result["text"], str)
        self.assertEqual(result["text"], "HELLO 9DRIVE\nREAL MODEL TEST")
        self.assertLessEqual(len(result["text"].encode("utf-16-le")) // 2, 8192)
        self.assertEqual(validate_result(result, job.task, job), result)
        self.assertEqual(detection.process(preview, job), result)

    def test_detects_cat_fixture_and_validates(self):
        job = _job(task="image.object_detection")
        preview = CAT_PREVIEW.read_bytes()
        result = detection.run(job, preview)
        self.assertEqual(set(result), {"objects"})
        objects = result["objects"]
        self.assertTrue(0 < len(objects) <= 64)
        self.assertEqual(objects[0]["label"], "cat")
        self.assertGreater(objects[0]["score"], 0.5)
        box = objects[0]["box"]
        self.assertTrue(0 <= box[0] < box[2] <= 1 and 0 <= box[1] < box[3] <= 1)
        self.assertEqual(validate_result(result, job.task, job), result)
        self.assertEqual(detection.process(preview, job), result)

    def test_blank_images_return_empty_results(self):
        from PIL import Image

        buffer = io.BytesIO()
        Image.new("RGB", (384, 200), (255, 255, 255)).save(buffer, format="WEBP", quality=90)
        blank = buffer.getvalue()
        ocr_job = _job()
        ocr = detection.run(ocr_job, blank)
        self.assertEqual(ocr, {"text": ""})
        self.assertEqual(validate_result(ocr, ocr_job.task, ocr_job), ocr)
        detection_job = _job(task="image.object_detection")
        objects = detection.run(detection_job, blank)
        self.assertEqual(objects, {"objects": []})
        self.assertEqual(validate_result(objects, detection_job.task, detection_job), objects)


if __name__ == "__main__":
    unittest.main()
