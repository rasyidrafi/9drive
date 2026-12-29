"""Tests for the real_models example plugin (skip cleanly without models).

Run with the venv built by setup_venv.sh, from worker/examples/real_models/:
  python3 -m unittest tests.test_plugin -v
Models/fixtures default to the vendored defaults; override with env:
  NINE_DRIVE_REAL_MODELS_DIR, NINE_DRIVE_TESSERACT_BIN, NINE_DRIVE_TESSDATA_PREFIX
Heavy tests (network-free, CPU only) skip when weights are absent so CI
without downloads still passes the fast dispatch/validation tests.
"""
from __future__ import annotations

import json
import math
import os
import sys
import unittest
from pathlib import Path
from unittest.mock import patch

HERE = Path(__file__).resolve().parents[1]
WORKER = HERE.parent.parent
for p in (str(WORKER), str(HERE)):
    if p not in sys.path:
        sys.path.insert(0, p)
os.environ.setdefault("NINE_DRIVE_REAL_MODELS_DIR", "/tmp/9drive-real-models/models")

from nine_drive_worker import Job, PluginError  # noqa: E402
from nine_drive_worker.runner import _infer_frames, validate_result  # noqa: E402
import real_models  # noqa: E402

MODELS = Path(os.environ["NINE_DRIVE_REAL_MODELS_DIR"])
FIXTURE = HERE / "fixture"


def _job(key):
    return Job(id="test", task=key[0], schema_version=4, model_id=key[1],
               model_revision=key[2], attempt=1, rendition="preview-1536" if key[0] == "face.analysis" else "preview-384", mime_type="image/webp",
               taxonomy_version=1 if key[0] == "image.classification" else None)


def _preview(name):
    return (FIXTURE / name).read_bytes()


def _have(*rels):
    return all((MODELS / r).is_file() for r in rels)


@unittest.skipUnless(_have("image_classification_mobilenetv2_2022apr.onnx", "imagenet1k_labels.txt"),
                     "MobileNet weights not downloaded (run setup_models.py)")
class ClassificationTests(unittest.TestCase):
    def test_top_result_maps_to_animal_cat(self):
        job = _job(real_models.CLASSIFICATION_KEY)
        result = real_models.process(_preview("cat-preview-384.webp"), job)
        validated = validate_result(result, "image.classification", job)
        self.assertEqual(validated["taxonomyVersion"], 1)
        top = validated["labels"][0]
        self.assertEqual(top["label"], "animal")
        self.assertTrue(0.1 < top["score"] <= 1.0)
        cat = next(child["label"] for child in top.get("children", []) if child["label"] == "cat")
        self.assertEqual(cat, "cat")
        self.assertTrue(0.1 < top["children"][0]["score"] <= 1.0)

    def test_rejects_other_taxonomy_version(self):
        job = _job(real_models.CLASSIFICATION_KEY)
        job = Job(id=job.id, task=job.task, schema_version=job.schema_version, model_id=job.model_id,
                  model_revision=job.model_revision, attempt=job.attempt, rendition=job.rendition,
                  mime_type=job.mime_type, taxonomy_version=2)
        with self.assertRaises(PluginError) as ctx:
            real_models.process(_preview("cat-preview-384.webp"), job)
        self.assertEqual(ctx.exception.code, "UNSUPPORTED")


class ClipTests(unittest.TestCase):
    @unittest.skipUnless(_have("clip/onnx/vision_model_quantized.onnx", "clip/preprocessor_config.json"),
                         "Pinned CLIP embedding artifacts not downloaded")
    def test_embedding_is_unit_512(self):
        job = _job(real_models.EMBEDDING_KEY)
        result = real_models.process(_preview("cat-preview-384.webp"), job)
        validate_result(result, "image.embedding", job)
        vec = result["vector"]
        self.assertEqual(len(vec), 512)
        self.assertAlmostEqual(math.sqrt(sum(v * v for v in vec)), 1.0, places=5)

    @unittest.skipUnless(_have("clip/onnx/vision_model_quantized.onnx", "clip/onnx/text_model_quantized.onnx",
                               "clip/tokenizer.json"), "CLIP caption artifacts not downloaded")
    def test_caption_retrieval_picks_cat_sentence(self):
        result = real_models.process(_preview("cat-preview-384.webp"), _job(real_models.CAPTION_KEY))
        validate_result(result, "image.caption")
        self.assertIn("cat", result["caption"].lower())


@unittest.skipUnless(_have("object_detection_yolox_2022nov.onnx"), "YOLOX weights not downloaded")
class DetectionTests(unittest.TestCase):
    def test_detects_cat(self):
        result = real_models.process(_preview("cat-preview-384.webp"), _job(real_models.DETECTION_KEY))
        validate_result(result, "image.object_detection")
        labels = [o["label"] for o in result["objects"]]
        self.assertIn("cat", labels)
        cat = next(o for o in result["objects"] if o["label"] == "cat")
        self.assertGreater(cat["score"], 0.3)
        box = cat["box"]
        self.assertTrue(0 <= box[0] < box[2] <= 1 and 0 <= box[1] < box[3] <= 1)


from face_artifacts import EDGEFACE_FILE, RELEASE_LOCK, YUNET_FILE


@unittest.skipUnless(RELEASE_LOCK.is_file() and _have(YUNET_FILE, EDGEFACE_FILE),
                     "Requires YuNet and the verified, release-pinned EdgeFace ONNX")
class FaceTests(unittest.TestCase):
    def test_late_face_and_repeated_observation(self):
        face = _preview('face-preview-384.webp')
        frames = [_preview('cat-preview-384.webp'), face, face]
        result = _infer_frames(frames, _job(real_models.FACE_KEY), real_models.process)
        self.assertEqual(len(result['faces']), 1)
        self.assertEqual(result['faces'][0]['frameIndex'], 1)
        self.assertEqual(len(result['faces'][0]['vector']), 512)

    def test_one_face_with_512d_vector(self):
        result = _infer_frames([_preview("face-preview-384.webp")], _job(real_models.FACE_KEY), real_models.process)
        self.assertEqual(len(result["faces"]), 1)
        face = result["faces"][0]
        self.assertEqual(len(face["vector"]), 512)
        self.assertAlmostEqual(sum(v * v for v in face["vector"]), 1)
        self.assertEqual(set(face["quality"]), {"size", "sharpness", "exposure", "pose", "visibility"})
        self.assertGreater(face["score"], 0.5)


def _have_tesseract():
    import shutil
    return shutil.which("tesseract") is not None


@unittest.skipUnless(bool(os.environ.get("NINE_DRIVE_TESSERACT_BIN")) or _have_tesseract(),
                     "Tesseract binary not available")
class OcrTests(unittest.TestCase):
    def test_reads_rendered_text(self):
        result = real_models.process(_preview("text-preview-384.webp"), _job(real_models.OCR_KEY))
        validate_result(result, "image.ocr")
        self.assertIn("HELLO 9DRIVE", result["text"])
        self.assertIn("REAL MODEL TEST", result["text"])


@unittest.skipUnless(_have("text_detection_en_ppocrv3_2023may.onnx", "text_recognition_CRNN_EN_2021sep.onnx"),
                     "PP-OCR/CRNN weights not downloaded")
class CrnnOcrAltTests(unittest.TestCase):
    """Independent second OCR engine: PP-OCRv3 detection + CRNN-EN recognition.

    CRNN-EN's charset is digits + lowercase a-z only, so exact-case text is
    impossible for it by design; assert the lowercase normalization instead.
    """
    def test_crnn_reads_lowercase(self):
        text = _ppocr_crnn_ocr(_preview("text-preview-384.webp"))
        self.assertIn("hellosdrive", text.replace(" ", ""))
        self.assertIn("realmodeltest", text.replace(" ", ""))


def _ppocr_crnn_ocr(preview: bytes) -> str:
    import cv2
    import numpy as np
    from PIL import Image
    from io import BytesIO

    with Image.open(BytesIO(preview), formats=["WEBP"]) as im:
        rgb = np.array(im.convert("RGB"))
    bgr = rgb[:, :, ::-1].copy()
    big = cv2.resize(bgr, (736, 736))
    det_net = cv2.dnn.readNet(str(MODELS / "text_detection_en_ppocrv3_2023may.onnx"))
    det = cv2.dnn_TextDetectionModel_DB(det_net)
    det.setBinaryThreshold(0.3)
    det.setPolygonThreshold(0.5)
    det.setUnclipRatio(2.0)
    det.setMaxCandidates(200)
    det.setInputSize((736, 736))
    det.setInputMean((123.675, 116.28, 103.53))
    det.setInputScale(1.0 / 255.0 / np.array([0.229, 0.224, 0.225]))
    boxes, _ = det.detect(big)
    rec = cv2.dnn.readNet(str(MODELS / "text_recognition_CRNN_EN_2021sep.onnx"))
    charset = "0123456789abcdefghijklmnopqrstuvwxyz"
    sx, sy = rgb.shape[1] / 736, rgb.shape[0] / 736
    lines = []
    for box in boxes or []:
        verts = np.array(box).reshape(4, 2).astype(np.float32)
        verts[:, 0] *= sx
        verts[:, 1] *= sy
        target = np.array([[0, 31], [0, 0], [99, 0], [99, 31]], dtype=np.float32)
        crop = cv2.warpPerspective(bgr, cv2.getPerspectiveTransform(verts, target), (100, 32))
        gray = cv2.cvtColor(crop, cv2.COLOR_BGR2GRAY)
        blob = cv2.dnn.blobFromImage(gray, size=(100, 32), mean=127.5, scalefactor=1 / 127.5)
        rec.setInput(blob)
        out = rec.forward()
        raw = "".join(charset[int(np.argmax(out[i][0])) - 1] if int(np.argmax(out[i][0])) else "-"
                      for i in range(out.shape[0]))
        lines.append("".join(ch for j, ch in enumerate(raw)
                             if ch != "-" and not (j > 0 and raw[j] == raw[j - 1])))
    return " ".join(lines)


class DispatchTests(unittest.TestCase):
    def test_builtin_loads_package_plugin(self):
        from nine_drive_worker import builtins
        job = _job(real_models.FACE_KEY)
        with patch("examples.real_models.real_models.process", return_value={"faces": []}) as process:
            self.assertEqual(builtins.face(job, b"preview"), {"faces": []})
        process.assert_called_once_with(b"preview", job)

    def test_unknown_triple_is_unsupported(self):
        job = Job(id="t", task="image.ocr", schema_version=1, model_id="nope", model_revision="v1",
                  attempt=1, rendition="preview-384", mime_type="image/webp")
        with self.assertRaises(PluginError) as ctx:
            real_models.process(_preview("text-preview-384.webp"), job)
        self.assertEqual(ctx.exception.code, "UNSUPPORTED")

    def test_empty_preview_is_invalid_input(self):
        with self.assertRaises(PluginError) as ctx:
            real_models.process(b"", _job(real_models.EMBEDDING_KEY))
        self.assertEqual(ctx.exception.code, "INVALID_INPUT")

    def test_grants_match_plugin_keys(self):
        import re
        grants = json.loads((HERE / "grants.json").read_text(encoding="utf-8"))
        triples = {(g["task"], g["modelId"], g["modelRevision"]) for g in grants}
        default_keys = set(real_models.HANDLED)
        self.assertEqual(triples, default_keys)
        self.assertEqual(len(grants), len(default_keys))
        # Backend tasks.ts / SDK MODEL regex: ^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,95}$
        # (no '+' allowed — regressions here fail enrollment server-side).
        pat = re.compile(r"^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,95}$")
        for g in grants:
            self.assertRegex(g["modelId"], pat)
            self.assertRegex(g["modelRevision"], pat)
        # SDK Config.from_env must accept the exact grants.json payload.
        import os as _os
        from nine_drive_worker.client import Config
        _os.environ["NINE_DRIVE_WORKER_URL"] = "https://example.com/api/worker/v2/ai"
        _os.environ["NINE_DRIVE_GRANTS"] = (HERE / "grants.json").read_text(encoding="utf-8")
        _os.environ.pop("NINE_DRIVE_ALLOW_HTTP", None)
        cfg = Config.from_env()
        self.assertEqual(len(cfg.grants), len(default_keys))


if __name__ == "__main__":
    unittest.main()
