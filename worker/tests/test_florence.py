"""Tests for the optional Florence-2 CPU captioning plugin and downloader.

The downloader and dispatch/validation tests run with the stdlib-only SDK and
no model files. Real inference tests skip cleanly unless the pinned model and
the optional inference dependencies are installed in the current interpreter.
"""
from __future__ import annotations

import hashlib
import importlib.util
import io
import json
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest import mock

HERE = Path(__file__).resolve().parent
WORKER = HERE.parent
if str(WORKER) not in sys.path:
    sys.path.insert(0, str(WORKER))

from nine_drive_worker import Job, PluginError  # noqa: E402
from nine_drive_worker import florence  # noqa: E402
from nine_drive_worker.runner import validate_result  # noqa: E402

_DOWNLOAD_SPEC = importlib.util.spec_from_file_location(
    "download_florence", WORKER / "scripts" / "download_florence.py")
assert _DOWNLOAD_SPEC and _DOWNLOAD_SPEC.loader
download_florence = importlib.util.module_from_spec(_DOWNLOAD_SPEC)
_DOWNLOAD_SPEC.loader.exec_module(download_florence)

FIXTURE = WORKER / "examples" / "real_models" / "fixture" / "cat-preview-384.webp"


def _job(task="image.caption", model_id=florence.MODEL_ID,
         model_revision=florence.MODEL_REVISION):
    return Job(
        id="test-job", task=task, schema_version=1, model_id=model_id,
        model_revision=model_revision, attempt=1, rendition="preview-384",
        mime_type="image/webp",
    )


def _have_inference_deps():
    try:
        import numpy  # noqa: F401
        import onnxruntime  # noqa: F401
        from PIL import Image  # noqa: F401
        from tokenizers import Tokenizer  # noqa: F401
        return True
    except Exception:
        return False


def _have_models():
    directory = florence.models_dir()
    return all((directory / relative).is_file() for relative in florence.REQUIRED_FILES)


class DispatchAndValidationTests(unittest.TestCase):
    def test_rejects_other_grants_before_loading_anything(self):
        cases = (
            _job(task="image.ocr"),
            _job(model_id="microsoft/Florence-2-large"),
            _job(model_revision="cpu-v2"),
        )
        for job in cases:
            with self.subTest(job=job), self.assertRaises(PluginError) as ctx:
                florence.run(job, b"")
            self.assertEqual(ctx.exception.code, "UNSUPPORTED")

    def test_empty_or_non_image_input_is_invalid_input(self):
        for bad in (b"", "not bytes", bytearray(b"x"), b"not an image"):
            with self.subTest(bad=type(bad).__name__), self.assertRaises(PluginError) as ctx:
                florence.run(_job(), bad)
            self.assertEqual(ctx.exception.code, "INVALID_INPUT")

    def test_model_directory_resolution(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            with mock.patch.dict(os.environ, {"NINE_MODELS": str(root / "models")}, clear=True):
                self.assertEqual(florence.models_dir(), root / "models" / "florence")
                self.assertEqual(
                    download_florence.default_models_dir(),
                    root / "models" / "florence",
                )
            with mock.patch.dict(os.environ, {"HOME": str(root)}, clear=True):
                expected = root / ".local" / "share" / "9drive" / "models" / "florence"
                self.assertEqual(florence.models_dir(), expected)
                self.assertEqual(download_florence.default_models_dir(), expected)

    @unittest.skipUnless(FIXTURE.is_file(), "cat preview fixture unavailable")
    def test_missing_models_are_temporary(self):
        with tempfile.TemporaryDirectory() as temporary:
            try:
                with mock.patch.dict(os.environ, {"NINE_MODELS": temporary}):
                    with self.assertRaises(PluginError) as ctx:
                        florence.run(_job(), FIXTURE.read_bytes())
                self.assertEqual(ctx.exception.code, "TEMPORARY")
            finally:
                florence._reset_runtime()


class DownloaderTests(unittest.TestCase):
    def test_pinned_manifest_and_requirements(self):
        required = {entry[0] for entry in download_florence.FILES}
        self.assertEqual(required, set(florence.REQUIRED_FILES))
        self.assertTrue(all(entry[1].startswith(download_florence.BASE_URL + "/")
                            for entry in download_florence.FILES))
        self.assertIn(download_florence.UPSTREAM_REVISION, download_florence.BASE_URL)
        for relative, url, sha256, size in download_florence.FILES:
            self.assertTrue(url.endswith("/" + relative))
            self.assertRegex(sha256, r"^[0-9a-f]{64}$")
            self.assertIsInstance(size, int)
            self.assertGreater(size, 0)
        self.assertTrue(any(path.endswith("_quantized.onnx")
                            for path in required))

        requirements = (WORKER / "requirements-florence.txt").read_text(encoding="utf-8")
        self.assertNotIn("torch", requirements.lower())
        self.assertNotIn("transformers", requirements.lower())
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
            "tokenizers": "0.22.2",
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
            download_florence.download_file(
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
            with self.assertRaises(download_florence.DownloadError):
                download_florence.download_file(
                    "https://example.invalid/model.bin", destination,
                    "0" * 64, len(payload), opener=opener,
                )
            self.assertFalse(destination.exists())
            self.assertFalse(destination.with_name("model.bin.part").exists())
            with self.assertRaises(download_florence.DownloadError):
                download_florence.download_file(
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
            manifest = download_florence.download_all(root, files=files, opener=opener)
            self.assertEqual(calls, ["https://example.invalid/tiny.bin"])
            self.assertEqual(manifest["modelId"], florence.MODEL_ID)
            self.assertEqual(manifest["modelRevision"], florence.MODEL_REVISION)
            self.assertEqual(manifest["files"][0]["sha256"], sha256)
            on_disk = json.loads((root / "manifest.json").read_text())
            self.assertEqual(on_disk, manifest)
            calls.clear()
            second = download_florence.download_all(root, files=files, opener=must_not_download)
            self.assertEqual(calls, [])
            self.assertEqual(second, manifest)


@unittest.skipUnless(_have_inference_deps() and _have_models() and FIXTURE.is_file(),
                     "Florence-2 models or inference dependencies are not available")
class RealSmokeTests(unittest.TestCase):
    def test_cat_caption_is_generative_and_sdk_valid(self):
        preview = FIXTURE.read_bytes()
        job = _job()
        result = florence.run(job, preview)
        self.assertEqual(set(result), {"caption"})
        self.assertIsInstance(result["caption"], str)
        self.assertIn("cat", result["caption"].lower())
        units = len(result["caption"].encode("utf-16-le")) // 2
        self.assertTrue(0 < units <= 1024)
        self.assertEqual(validate_result(result, job.task, job), result)

        # The runner adapter must return the same deterministic result.
        self.assertEqual(florence.process(preview, job), result)


if __name__ == "__main__":
    unittest.main()
