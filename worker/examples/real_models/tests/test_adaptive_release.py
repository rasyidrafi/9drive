import hashlib
import json
import sys
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace
import unittest
from unittest.mock import patch

HERE = Path(__file__).resolve().parents[1]
WORKER = HERE.parent.parent
for path in (str(WORKER), str(HERE)):
    if path not in sys.path:
        sys.path.insert(0, path)

import export_edgeface as exporter
import face_artifacts as artifacts
import real_models
from nine_drive_worker import Job, PluginError
from nine_drive_worker.edgeface import KEY


class AdaptiveReleaseTests(unittest.TestCase):
    def test_only_current_release_lock_is_accepted(self):
        v2 = artifacts.lock_manifest("b" * 64, artifacts.RELEASE_V2)
        self.assertEqual(v2["schema"], "9drive-face-release-lock-v2")
        self.assertEqual(v2["pipeline"], KEY[2])
        self.assertEqual(v2["sampling"], "face-adaptive-v2")
        with self.assertRaises(ValueError):
            artifacts.lock_manifest("b" * 64, "unapproved-release")

        with TemporaryDirectory() as temp:
            v2_path = Path(temp) / artifacts.LOCK_FILE
            v2_path.write_text(json.dumps(v2), encoding="utf-8")
            with patch.object(artifacts, "RELEASE_LOCK", v2_path):
                self.assertEqual(artifacts.release_digest(artifacts.RELEASE_V2), "b" * 64)
                v2_path.write_text(json.dumps({**v2, "schema": "9drive-face-release-lock-v1"}), encoding="utf-8")
                with self.assertRaises(artifacts.ArtifactError):
                    artifacts.release_digest(artifacts.RELEASE_V2)

    def test_offline_publisher_names_v2_lock_from_exporter_output(self):
        with TemporaryDirectory() as temp:
            args = SimpleNamespace(release_dir=Path(temp) / "v2-release", release_lock=artifacts.RELEASE_V2)
            outputs = [b"fixture-gated local ONNX", b"fixture-gated local ONNX"]

            def fake_export(_args, staging):
                path = staging / artifacts.EDGEFACE_FILE
                path.write_bytes(outputs.pop(0))
                return path

            with patch.object(exporter, "export_once", side_effect=fake_export):
                digest = exporter.publish_release(args)
            lock_path = args.release_dir / artifacts.LOCK_FILE
            self.assertEqual(digest, hashlib.sha256(b"fixture-gated local ONNX").hexdigest())
            self.assertEqual(json.loads(lock_path.read_text(encoding="utf-8")),
                             artifacts.lock_manifest(digest, artifacts.RELEASE_V2))

    def test_example_plugin_dispatches_exact_face_tuple_only(self):
        self.assertIn(KEY, real_models.HANDLED)
        rgb = object()
        v2_job = Job("fixture", KEY[0], 4, KEY[1], KEY[2], 1,
                     "preview-1536", "image/webp")
        with patch.object(real_models, "_load_image", return_value=rgb), \
                patch.object(real_models, "_faces", return_value={"faces": []}) as v2:
            self.assertEqual(real_models.process(b"preview", v2_job), {"faces": []})
        v2.assert_called_once_with(rgb)

        unknown = Job("fixture", KEY[0], 4, KEY[1], "yunet23mar-edgeface-s-gamma-v1", 1,
                      "preview-1536", "image/webp")
        with self.assertRaises(PluginError) as failure:
            real_models.process(b"preview", unknown)
        self.assertEqual(failure.exception.code, "UNSUPPORTED")


if __name__ == "__main__":
    unittest.main()
