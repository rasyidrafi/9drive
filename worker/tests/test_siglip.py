"""Unit and real-model tests for the SigLIP 2 CPU worker plugin."""
from __future__ import annotations

import hashlib
import importlib.util
import json
import math
import os
from pathlib import Path
import sys
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import Mock, patch

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from nine_drive_worker import Job, PluginError
from nine_drive_worker import siglip
from nine_drive_worker.runner import validate_result

MODEL_ID = "google/siglip2-base-patch16-224"
MODEL_REVISION = "cpu-v1"
CAT_FIXTURE = ROOT / "examples" / "real_models" / "fixture" / "cat-preview-384.webp"
FACE_FIXTURE = ROOT / "examples" / "real_models" / "fixture" / "face-preview-384.webp"


def taxonomy(version=7):
    return {
        "version": version,
        "maxRoots": 12,
        "maxChildrenPerRoot": 4,
        "maxNodesPerImage": 64,
        "roots": [
            {"id": "animal", "label": "animal", "requiresChild": True, "children": [
                {"id": "cat", "label": "cat"},
                {"id": "dog", "label": "dog"},
                {"id": "other_animal", "label": "other animal"},
                {"id": "bird", "label": "bird"},
                {"id": "fish", "label": "fish"},
            ]},
            {"id": "person", "label": "person", "requiresChild": False, "children": [
                {"id": "portrait", "label": "portrait"},
                {"id": "other_person", "label": "other person"},
            ]},
            {"id": "plant", "label": "plant", "requiresChild": False, "children": [
                {"id": "tree", "label": "tree"},
                {"id": "flower", "label": "flower"},
            ]},
            {"id": "other", "label": "other", "requiresChild": False, "terminal": True, "children": []},
        ],
    }


def make_job(task, *, version=None, doc=None):
    kwargs = {}
    if task == "image.classification":
        kwargs["taxonomy_version"] = version if version is not None else 1
        if doc is not None:
            kwargs["_taxonomy"] = doc
    return Job("job-id", task, 1, MODEL_ID, MODEL_REVISION, 1,
               "preview-384", "image/webp", **kwargs)


class CompositionTests(unittest.TestCase):
    def test_dynamic_hierarchy_and_validation(self):
        doc = taxonomy(7)
        result = siglip._compose_classification(
            doc,
            root_scores=[0.01, 0.02, 0.015, 0.0],
            child_scores=[
                [0.9, 0.2, 0.1, 0.05, 0.01],
                [0.8, 0.4],
                [0.01, 0.01],
                [],
            ],
        )
        job = make_job("image.classification", version=7, doc=doc)
        self.assertEqual(validate_result(result, "image.classification", job), result)
        self.assertEqual(result["taxonomyVersion"], 7)
        self.assertEqual([entry["label"] for entry in result["labels"]], ["animal", "person"])
        self.assertEqual(result["labels"][0]["score"], 0.9)
        self.assertEqual([c["label"] for c in result["labels"][0]["children"]], ["cat"])
        self.assertEqual(
            [c["label"] for c in result["labels"][1]["children"]],
            ["portrait", "other person"],
        )
        self.assertLessEqual(len(result["labels"][0]["children"]), 4)

    def test_terminal_root_is_exclusive(self):
        doc = taxonomy(3)
        result = siglip._compose_classification(
            doc,
            root_scores=[0.0001, 0.0002, 0.0003, 0.9],
            child_scores=[[0.0008] * 5, [0.0007] * 2, [0.0001] * 2, []],
        )
        self.assertEqual(result, {
            "taxonomyVersion": 3,
            "labels": [{"label": "other", "score": 0.9}],
        })
        job = make_job("image.classification", version=3, doc=doc)
        validate_result(result, "image.classification", job)

    def test_weak_tail_and_terminal_do_not_displace_real_matches(self):
        doc = siglip._DEFAULT_TAXONOMY_V1
        roots = doc["roots"]
        scores = {"person": 0.002585, "building": 0.001631, "other": 0.003,
                  "screenshot": 0.000664, "single_person": 0.001509,
                  "other_person": 0.002018, "portrait_close_up": 0.000981}
        result = siglip._compose_classification(
            doc, [scores.get(r["id"], 0) for r in roots],
            [[scores.get(c["id"], 0) for c in r["children"]] for r in roots])
        self.assertEqual([r["label"] for r in result["labels"]], ["person", "building"])
        self.assertEqual(result["labels"][0]["children"], [{"label": "single person", "score": 0.001509}])
        self.assertNotIn("children", result["labels"][1])

    def test_requires_child_and_child_cap(self):
        doc = taxonomy(4)
        result = siglip._compose_classification(
            doc,
            root_scores=[0.9, 0.01, 0.01, 0.0],
            child_scores=[
                [0.0004, 0.0003, 0.0002, 0.0001, 0.00005],
                [0.001, 0.001],
                [0.001, 0.001],
                [],
            ],
        )
        self.assertEqual(result["labels"][0]["label"], "animal")
        children = result["labels"][0]["children"]
        self.assertTrue(children)
        self.assertLessEqual(len(children), 4)
        job = make_job("image.classification", version=4, doc=doc)
        validate_result(result, "image.classification", job)

    def test_terminal_only_taxonomy(self):
        doc = {
            "version": 9,
            "maxRoots": 12,
            "maxChildrenPerRoot": 4,
            "maxNodesPerImage": 64,
            "roots": [
                {"id": "other", "label": "other", "requiresChild": False,
                 "terminal": True, "children": []},
            ],
        }
        result = siglip._compose_classification(doc, [0.5], [[]])
        self.assertEqual(result, {"taxonomyVersion": 9,
                                  "labels": [{"label": "other", "score": 0.5}]})
        validate_result(result, "image.classification",
                        make_job("image.classification", version=9, doc=doc))

    def test_taxonomy_validation_and_fallback(self):
        doc = taxonomy(2)
        job = make_job("image.classification", version=2, doc=doc)
        self.assertIs(siglip._taxonomy_for_job(job), doc)
        fallback = siglip._taxonomy_for_job(make_job("image.classification", version=1))
        self.assertEqual(fallback["version"], 1)
        self.assertEqual(len(fallback["roots"]), 12)
        for bad in (
            make_job("image.classification", version=2),
            make_job("image.classification", version=1, doc=doc),
            make_job("image.classification", version=2, doc={"version": 2, "roots": []}),
        ):
            with self.subTest(job=bad), self.assertRaises(PluginError) as caught:
                siglip._taxonomy_for_job(bad)
            self.assertIn(caught.exception.code, ("TEMPORARY", "INFERENCE_FAILED"))


class DispatchTests(unittest.TestCase):
    def test_vision_failure_chains_cause(self):
        vision = Mock()
        vision.get_outputs.side_effect = RuntimeError('boom')
        runtime = siglip._Runtime(Path('.'), vision)
        with self.assertRaises(PluginError) as caught:
            siglip._run_vision(runtime, object())
        self.assertEqual(caught.exception.code, 'INFERENCE_FAILED')
        self.assertIsInstance(caught.exception.__cause__, RuntimeError)
        self.assertEqual(str(caught.exception.__cause__), 'boom')

    def test_rejects_unknown_grants_and_invalid_bytes(self):
        unknown = Job("job-id", "image.ocr", 1, MODEL_ID, MODEL_REVISION, 1,
                      "preview-384", "image/webp")
        with self.assertRaises(PluginError) as caught:
            siglip.run(unknown, b"not-an-image")
        self.assertEqual(caught.exception.code, "UNSUPPORTED")
        wrong_revision = Job("job-id", "image.embedding", 1, MODEL_ID, "v2", 1,
                             "preview-384", "image/webp")
        with self.assertRaises(PluginError) as caught:
            siglip.run(wrong_revision, b"not-an-image")
        self.assertEqual(caught.exception.code, "UNSUPPORTED")
        embedding = make_job("image.embedding")
        for invalid in (b"", "string", bytearray(b"WEBP")):
            with self.subTest(invalid=type(invalid)), self.assertRaises(PluginError) as caught:
                siglip.run(embedding, invalid)
            self.assertEqual(caught.exception.code, "INVALID_INPUT")

    def test_missing_models_is_temporary(self):
        image = CAT_FIXTURE.read_bytes() if CAT_FIXTURE.is_file() else b"RIFF\x04\x00\x00\x00WEBP"
        with TemporaryDirectory() as directory, patch.dict(
                os.environ, {"NINE_MODELS": directory}):
            siglip._reset_caches()
            with self.assertRaises(PluginError) as caught:
                siglip.run(make_job("image.embedding"), image)
            self.assertEqual(caught.exception.code, "TEMPORARY")
        siglip._reset_caches()


class DownloadScriptTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        path = ROOT / "scripts" / "download_siglip.py"
        spec = importlib.util.spec_from_file_location("download_siglip_test", path)
        cls.download = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(cls.download)

    def test_manifest_is_pinned_and_hashed(self):
        self.assertEqual(self.download.MODEL_ID, MODEL_ID)
        self.assertEqual(self.download.MODEL_REVISION, MODEL_REVISION)
        self.assertRegex(self.download.SOURCE_REVISION, r"^[0-9a-f]{40}$")
        names = {name for _, name, _, _ in self.download.ASSETS}
        self.assertTrue({"vision_model_int8.onnx", "text_model_int8.onnx",
                         "tokenizer.json"} <= names)
        for _, name, size, digest in self.download.ASSETS:
            self.assertGreater(size, 0, name)
            self.assertRegex(digest, r"^[0-9a-f]{64}$", name)

    def test_default_dir_respects_nine_models(self):
        with TemporaryDirectory() as directory, patch.dict(
                os.environ, {"NINE_MODELS": directory}):
            self.assertEqual(self.download.default_dir(), Path(directory) / "siglip")
        with patch.dict(os.environ, {}, clear=True):
            self.assertEqual(
                self.download.default_dir(),
                Path.home() / ".local" / "share" / "9drive" / "models" / "siglip",
            )

    def test_verify_detects_tampering(self):
        data = b"tiny"
        digest = hashlib.sha256(data).hexdigest()
        asset = (("src/tiny.bin", "tiny.bin", len(data), digest),)
        with TemporaryDirectory() as directory:
            root = Path(directory)
            (root / "tiny.bin").write_bytes(data)
            manifest = {
                "sourceRevision": self.download.SOURCE_REVISION,
                "files": [{"path": "tiny.bin"}],
            }
            (root / "manifest.json").write_text(json.dumps(manifest))
            with patch.object(self.download, "ASSETS", asset):
                self.download.verify(root, quiet=True)
                (root / "tiny.bin").write_bytes(b"tampered")
                with self.assertRaises(RuntimeError):
                    self.download.verify(root, quiet=True)


def _heavy_ready():
    if not (CAT_FIXTURE.is_file() and FACE_FIXTURE.is_file()):
        return False
    try:
        import numpy  # noqa: F401
        import onnxruntime  # noqa: F401
        from PIL import Image  # noqa: F401
        from tokenizers import Tokenizer  # noqa: F401
    except Exception:
        return False
    directory = siglip.models_dir()
    return all((directory / name).is_file()
               for name in (siglip.VISION_FILE, siglip.PREPROCESSOR_FILE, siglip.TEXT_FILE, siglip.TOKENIZER_FILE))


@unittest.skipUnless(_heavy_ready(), "SigLIP int8 models or CPU runtime unavailable")
class RealModelTests(unittest.TestCase):
    def setUp(self):
        siglip._reset_caches()

    def tearDown(self):
        siglip._reset_caches()

    def test_classification_dynamic_taxonomy_and_prompt_cache(self):
        cat = CAT_FIXTURE.read_bytes()
        job = make_job("image.classification", version=1, doc=siglip._DEFAULT_TAXONOMY_V1)
        result = siglip.run(job, cat)
        # Classification keeps its own cache without trusting its vision session for embedding.
        with patch.object(siglip, '_run_vision', wraps=siglip._run_vision) as vision:
            embedding = siglip.run(make_job('image.embedding'), cat)
            self.assertEqual(len(embedding['vector']), 768)
            vision.assert_called_once()
        validated = validate_result(result, "image.classification", job)
        self.assertEqual(validated, result)
        self.assertEqual(result["taxonomyVersion"], 1)
        self.assertEqual(result["labels"][0]["label"], "animal")
        self.assertIn("cat", [child["label"] for child in result["labels"][0]["children"]])
        for entry in result["labels"]:
            self.assertTrue(0.0 <= entry["score"] <= 1.0)
            for child in entry.get("children", []):
                self.assertTrue(0.0 <= child["score"] <= 1.0)

        runtime = siglip._get_runtime(need_text=True)
        cache_size = len(runtime.prompt_cache)
        self.assertEqual(cache_size, 88)
        with patch.object(siglip, "_run_text", wraps=siglip._run_text) as spy:
            again = siglip.run(job, cat)
            self.assertEqual(spy.call_count, 0)
        self.assertEqual(again, result)
        self.assertEqual(len(runtime.prompt_cache), cache_size)

        custom = {
            "version": 2,
            "maxRoots": 12,
            "maxChildrenPerRoot": 4,
            "maxNodesPerImage": 64,
            "roots": [
                {"id": "creature", "label": "creature", "requiresChild": True, "children": [
                    {"id": "axolotl", "label": "axolotl"},
                    {"id": "other_creature", "label": "other creature"},
                ]},
                {"id": "other", "label": "other", "requiresChild": False,
                 "terminal": True, "children": []},
            ],
        }
        dynamic_job = make_job("image.classification", version=2, doc=custom)
        with patch.object(siglip, "_run_text", wraps=siglip._run_text) as spy:
            dynamic = siglip.run(dynamic_job, cat)
            self.assertGreaterEqual(spy.call_count, 1)
        self.assertEqual(validate_result(dynamic, "image.classification", dynamic_job), dynamic)
        self.assertEqual(dynamic["taxonomyVersion"], 2)
        self.assertTrue({entry["label"] for entry in dynamic["labels"]} <=
                        {"creature", "other"})
        self.assertGreater(len(runtime.prompt_cache), cache_size)

    def test_embedding_768_unit_vector_and_invalid_preview(self):
        cat = CAT_FIXTURE.read_bytes()
        face = FACE_FIXTURE.read_bytes()
        job = make_job("image.embedding")
        first = siglip.run(job, cat)
        validate_result(first, "image.embedding", job)
        vector = first["vector"]
        self.assertEqual(len(vector), 768)
        self.assertTrue(all(isinstance(value, float) and math.isfinite(value)
                            for value in vector))
        norm = math.sqrt(math.fsum(value * value for value in vector))
        self.assertAlmostEqual(norm, 1.0, places=9)
        self.assertEqual(siglip.run(job, cat), first)
        other = siglip.run(job, face)["vector"]
        dot = math.fsum(a * b for a, b in zip(vector, other))
        self.assertLess(dot, 0.99)
        self.assertNotIn("torch", sys.modules)
        with self.assertRaises(PluginError) as caught:
            siglip.run(job, b"not-a-webp")
        self.assertEqual(caught.exception.code, "INVALID_INPUT")


if __name__ == "__main__":
    unittest.main()
