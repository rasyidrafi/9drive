import hashlib
import json
import os
from pathlib import Path
import subprocess
from tempfile import TemporaryDirectory
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

import numpy as np

import export_edgeface as exporter
import face_artifacts as artifacts
import face_pipeline as pipeline
from nine_drive_worker import PluginError


def row():
    return np.array([0, 0, 112, 112, *np.array(pipeline.TEMPLATE).ravel(), 0.9], dtype=np.float32)


class FacePipelineTest(unittest.TestCase):
    def test_verified_artifact_bytes_are_loaded_once(self):
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            detector_bytes, recognizer_bytes = b"fake detector", b"fake recognizer"
            (root / pipeline.YUNET_FILE).write_bytes(detector_bytes)
            (root / pipeline.EDGEFACE_FILE).write_bytes(recognizer_bytes)
            lock = root / artifacts.LOCK_FILE
            detector_hash = hashlib.sha256(detector_bytes).hexdigest()
            analyzer = pipeline.FacePipeline(root)
            rgb = np.zeros((112, 112, 3), dtype=np.uint8)
            with patch.multiple(artifacts, RELEASE_LOCK=lock, YUNET_SHA256=detector_hash), \
                    patch.object(pipeline, "YUNET_SHA256", detector_hash), \
                    patch.object(pipeline, "detector_from_bytes") as detector, \
                    patch.object(pipeline, "recognizer_from_bytes") as recognizer, \
                    patch.object(pipeline, "detect", return_value=None):
                lock.write_text(json.dumps(artifacts.lock_manifest(hashlib.sha256(recognizer_bytes).hexdigest())))
                for _ in range(2):
                    self.assertEqual(analyzer(rgb), {"faces": []})
            detector.assert_called_once_with(detector_bytes)
            recognizer.assert_called_once_with(recognizer_bytes)

    def test_missing_release_pin_and_wrong_hash_fail_closed(self):
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            path = root / pipeline.EDGEFACE_FILE
            path.write_bytes(b"unverified")
            analyzer = pipeline.FacePipeline(root)
            lock = root / 'trusted' / artifacts.LOCK_FILE
            lock.parent.mkdir()
            digest = hashlib.sha256(b"unverified").hexdigest()
            (root / artifacts.LOCK_FILE).write_text(json.dumps(artifacts.lock_manifest(digest)))
            with patch.object(artifacts, "RELEASE_LOCK", lock), \
                    patch.dict(os.environ, EDGEFACE_SHA256=digest), \
                    patch.object(pipeline, "recognizer_from_bytes") as recognizer, \
                    patch.object(pipeline, "detector_from_bytes") as detector:
                for text in (None, json.dumps(artifacts.lock_manifest("0" * 64))):
                    if text:
                        lock.write_text(text)
                    with self.assertRaises(PluginError) as ctx:
                        analyzer(np.zeros((112, 112, 3), dtype=np.uint8))
                    self.assertEqual(ctx.exception.code, "INFERENCE_FAILED")
                    self.assertIsInstance(ctx.exception.__cause__, artifacts.ArtifactError)
                    self.assertIsNone(analyzer.models)
                recognizer.assert_not_called()
                detector.assert_not_called()

    def test_lock_rejects_changed_missing_duplicate_and_unknown_fields(self):
        with TemporaryDirectory() as tmp:
            lock = Path(tmp) / artifacts.LOCK_FILE
            manifest = artifacts.lock_manifest("a" * 64)
            encoded = json.dumps(manifest)
            invalid = [encoded[:-1] + ', "onnx_sha256": "' + "a" * 64 + '"}', "[]", " " * 4097,
                       json.dumps({**manifest, "unknown": "field"})]
            for key in manifest:
                invalid.append(json.dumps({**manifest, key: "invalid"}))
                invalid.append(json.dumps({k: v for k, v in manifest.items() if k != key}))
            with patch.object(artifacts, "RELEASE_LOCK", lock):
                for text in invalid:
                    lock.write_text(text)
                    with self.assertRaises(artifacts.ArtifactError):
                        artifacts.release_digest()
                lock.write_text(encoded)
                self.assertEqual(artifacts.release_digest(), "a" * 64)

    def test_publisher_requires_two_matching_gated_exports_and_never_replaces_pins(self):
        with TemporaryDirectory() as tmp:
            args = SimpleNamespace(release_dir=Path(tmp) / "release")
            outputs = []

            def fake_export(_args, staging):
                path = staging / artifacts.EDGEFACE_FILE
                path.write_bytes(outputs.pop(0))
                return path

            with patch.object(exporter, "export_once", side_effect=fake_export) as export:
                outputs.extend([b"first", b"different"])
                with self.assertRaisesRegex(ValueError, "different ONNX bytes"):
                    exporter.publish_release(args)
                self.assertFalse(args.release_dir.exists())
                outputs.extend([b"first", b"first"])
                digest = exporter.publish_release(args)
                first, second = export.call_args_list[-2:]
                self.assertNotEqual(first.args[1], second.args[1])
                lock = args.release_dir / artifacts.LOCK_FILE
                self.assertEqual(json.loads(lock.read_text()), artifacts.lock_manifest(digest))
                self.assertEqual(lock.stat().st_mode & 0o777, 0o444)
                self.assertEqual((args.release_dir / artifacts.EDGEFACE_FILE).read_bytes(), b"first")
                with self.assertRaisesRegex(ValueError, "already exists"):
                    exporter.publish_release(args)
                self.assertEqual(export.call_count, 4)

    def test_failed_fixture_gate_publishes_nothing(self):
        with TemporaryDirectory() as tmp:
            args = SimpleNamespace(release_dir=Path(tmp) / "release")
            with patch.object(exporter, "export_once", side_effect=subprocess.CalledProcessError(1, "fixture")):
                with self.assertRaises(subprocess.CalledProcessError):
                    exporter.publish_release(args)
            self.assertEqual(list(Path(tmp).iterdir()), [])

    def test_exporter_verifies_every_input_before_model_loading(self):
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            pinned = b"synthetic approved input"
            digest = hashlib.sha256(pinned).hexdigest()
            args = SimpleNamespace(source=root, checkpoint=root / "checkpoint", yunet=root / "yunet")
            for filename in ("upstream.py", "checkpoint", "yunet", "fixture.webp"):
                path = root / filename
                path.write_bytes(pinned)
            with patch.multiple(exporter, SOURCE_FILES={"upstream.py": digest}, CHECKPOINT_SHA256=digest,
                                YUNET_SHA256=digest, FIXTURE_SHA256=digest, FIXTURE_FILE=root / "fixture.webp"):
                self.assertEqual(exporter._verified_inputs(args, root / "staging"), (pinned,) * 3)
                for filename in ("upstream.py", "checkpoint", "yunet", "fixture.webp"):
                    path = root / filename
                    path.write_bytes(b"unapproved")
                    with self.assertRaises(artifacts.ArtifactError):
                        exporter.export(args, root / "staging")
                    path.write_bytes(pinned)

    def test_rejects_bad_geometry_non_finite_and_invalid_confidence(self):
        gray = np.zeros((112, 112), dtype=np.uint8)
        for index, value in ((2, 0), (4, 90), (5, -8), (8, np.nan), (14, 1.5)):
            det = row()
            det[index] = value
            self.assertIsNone(pipeline.candidate(det, gray))
        det = row()
        det[4:14] = 42
        self.assertIsNone(pipeline.candidate(det, gray))

    def test_blur_clipping_and_darkness_reduce_quality(self):
        bright = np.tile([80, 180], (112, 56)).astype(np.uint8)
        item, _ = pipeline.candidate(row(), bright)
        flat, _ = pipeline.candidate(row(), np.full_like(bright, 128))
        dark, _ = pipeline.candidate(row(), np.zeros_like(bright))
        det = row()
        det[0] = -20
        clipped, _ = pipeline.candidate(det, bright)
        self.assertGreater(item["quality"]["sharpness"], flat["quality"]["sharpness"])
        self.assertGreater(item["quality"]["exposure"], dark["quality"]["exposure"])
        self.assertGreater(item["quality"]["visibility"], clipped["quality"]["visibility"])
        self.assertEqual(clipped["box"][0], 0)

    def test_crowded_image_ranks_valid_candidates_before_embedding_cap(self):
        invalid = row()
        invalid[4] = -1
        weak = row()
        weak[0] = -30
        strong = row()
        strong[14] = 0.61
        rows = np.array([invalid] * 65 + [weak] * 65 + [strong])
        mock_recognizer = Mock()
        mock_recognizer.run.return_value = [np.ones((1, 512), dtype=np.float32)]
        analyzer = pipeline.FacePipeline(Path("unused"))
        analyzer.models = (Mock(), mock_recognizer)
        with patch.object(pipeline, "detect", return_value=rows):
            faces = analyzer(np.full((112, 112, 3), 128, dtype=np.uint8))["faces"]
        self.assertEqual(len(faces), 64)
        self.assertEqual(mock_recognizer.run.call_count, 64)
        self.assertAlmostEqual(faces[0]["score"], 0.61)
        self.assertAlmostEqual(sum(v * v for v in faces[0]["vector"]), 1)
        self.assertTrue(all(0 <= value <= 1 for face in faces for value in face["quality"].values()))

    def test_alignment_preserves_order_rgb_channel_and_coordinate_geometry(self):
        rgb = np.zeros((122, 128, 3), dtype=np.uint8)
        rgb[10:122, 16:128, 0] = np.arange(112, dtype=np.uint8)
        rgb[10:122, 16:128, 1] = 255
        aligned = pipeline.align_rgb(rgb, np.array(pipeline.TEMPLATE) + [16, 10])
        np.testing.assert_array_equal(aligned, rgb[10:122, 16:128])
        tensor = pipeline.model_input(aligned)
        self.assertEqual(tensor.shape, (1, 3, 112, 112))
        self.assertEqual(tensor.dtype, np.float32)
        np.testing.assert_array_equal(tensor[0, :, 1, 1], np.array([2 / 255 - 1, 1, -1], dtype=np.float32))

    def test_rejects_malformed_vectors_instead_of_creating_observations(self):
        for malformed in (np.ones((1, 511), np.float32), np.ones((1, 512)), np.zeros((1, 512), np.float32),
                          np.full((1, 512), np.nan, np.float32)):
            with self.assertRaises(ValueError):
                pipeline.unit_vector(malformed)


if __name__ == "__main__":
    unittest.main()
