import json
import os
from pathlib import Path
from tempfile import TemporaryDirectory
import time
import unittest
from unittest.mock import Mock, patch

from examples.real_models import face_artifacts
from nine_drive_worker import Job, PluginError
from nine_drive_worker import builtins, profiles, runner
from nine_drive_worker.builtins import REGISTRY, manifest
from nine_drive_worker.client import Lease, completion_envelope, encode_json
from nine_drive_worker.edgeface import KEY, ADAPTER
from nine_drive_worker.faces import FRAME_LINKERS, QUALITY_FIELDS, link_frames


ROOT = Path(__file__).resolve().parents[2]
PROFILE_FILE = ROOT / "contracts/ai/profiles.json"
V2_DIGEST = "320490d71b467073f26e27a4cbff4080d1f74f708a1d692b938c1b400392b3f1"


def profile_rows():
    rows = json.loads(PROFILE_FILE.read_text(encoding="utf-8"))
    return next(row for row in rows if (row["task"], row["modelId"], row["modelRevision"]) == KEY)


def catalog_rows_without_v2():
    return [row for row in json.loads(PROFILE_FILE.read_text(encoding="utf-8"))
            if (row["task"], row["modelId"], row["modelRevision"]) != KEY]


class AdaptiveProfileTests(unittest.TestCase):
    def test_v2_profile_is_exactly_bounded(self):
        v2 = profile_rows()
        self.assertEqual(profiles.profile_digest(v2), V2_DIGEST)
        approved = profiles._shape(v2)
        self.assertEqual(approved.key, KEY)
        self.assertEqual(approved.digest, V2_DIGEST)
        self.assertEqual((approved.max_frames, approved.max_faces, approved.dimension), (16, 16, 512))
        self.assertEqual(approved.adapter, ADAPTER)

        changes = (
            {"releaseLock": "edgeface-release-v1"},
            {"sampling": "face-diversity-v1"},
            {"maxFrames": 11},
            {"maxFaces": 15},
            {"dimension": 256},
            {"video": False},
            {"adapter": "external"},
            {"peoplePolicy": None},
            {"artifacts": [{**v2["artifacts"][0], "sha256": "0" * 64}, v2["artifacts"][1]]},
            {"modelRevision": "yunet23mar-edgeface-s-gamma-v3"},
        )
        for change in changes:
            with self.subTest(change=change), self.assertRaises(ValueError):
                profiles._shape({**v2, **change})
        self.assertNotEqual(profiles.profile_digest(v2), profiles.profile_digest({**v2, "maxFrames": 8}))

    def test_catalog_and_builtin_dispatch_only_approved_v2(self):
        v2 = profile_rows()
        with TemporaryDirectory() as temp:
            manifest_path = Path(temp) / "profiles.json"
            manifest_path.write_text(json.dumps([*catalog_rows_without_v2(), v2]), encoding="utf-8")
            lock_path = Path(temp) / face_artifacts.LOCK_FILE
            lock_path.write_text(json.dumps(face_artifacts.lock_manifest("a" * 64, face_artifacts.RELEASE_V2)),
                                 encoding="utf-8")
            profiles._catalog.cache_clear()
            try:
                with patch.object(profiles, "_manifest_path", return_value=manifest_path), \
                        patch.dict(os.environ, {"AI_PROFILES": "[]"}), \
                        patch.object(face_artifacts, "RELEASE_LOCK", lock_path):
                    catalog = profiles.approved_profiles()
                    self.assertIn(KEY, catalog)
                    self.assertIn((KEY, ADAPTER), FRAME_LINKERS)
                    self.assertIs(FRAME_LINKERS[(KEY, ADAPTER)], link_frames)
                    grants = {tuple(row["grant"][key] for key in ("task", "modelId", "modelRevision"))
                              for row in manifest()}
                    self.assertIn(KEY, grants)

                    unknown = Job("fixture", "face.analysis", 4, KEY[1], "unapproved-v2", 1,
                                  "preview-1536", "image/webp")
                    with self.assertRaises(PluginError):
                        profiles.job_profile(unknown, unknown.task)
            finally:
                profiles._catalog.cache_clear()

    def test_builtin_skips_v2_smoke_without_trusted_lock(self):
        with TemporaryDirectory() as temp:
            manifest_path = Path(temp) / "profiles.json"
            manifest_path.write_text(PROFILE_FILE.read_text(encoding="utf-8"), encoding="utf-8")
            missing_lock = Path(temp) / face_artifacts.LOCK_FILE
            registry = {KEY: ("v2", Mock())}
            smoke_infer = Mock(return_value={"faces": []})
            profiles._catalog.cache_clear()
            try:
                with patch.object(profiles, "_manifest_path", return_value=manifest_path), \
                        patch.dict(os.environ, {"AI_PROFILES": "[]"}), \
                        patch.object(face_artifacts, "RELEASE_LOCK", missing_lock), \
                        patch.object(builtins, "REGISTRY", registry), \
                        patch.object(builtins, "_infer_frames", smoke_infer):
                    grants = {tuple(row["grant"][key] for key in ("task", "modelId", "modelRevision"))
                              for row in manifest()}
                    self.assertNotIn(KEY, grants)
                    builtins.smoke({}, ["face.analysis"])
                smoke_infer.assert_not_called()
            finally:
                profiles._catalog.cache_clear()

    def test_packed_face_job_keeps_once_success_exit_status(self):
        profile = profiles.approved_profiles()[KEY]
        job = Job("fixture", KEY[0], 4, KEY[1], KEY[2], 1,
                  "preview-1536", "image/webp", _profile=profile)
        face = {"box": [0.1, 0.1, 0.4, 0.4], "score": 0.9,
                "quality": dict.fromkeys(QUALITY_FIELDS, 0.9), "vector": [1.0] + [0.0] * 511,
                "frameIndex": 0}
        result = {"faces": [face, {**face, "box": [0.5, 0.1, 0.8, 0.4]}]}
        limit = len(encode_json(completion_envelope({"faces": [face]})))
        lease = Lease(job, "fixture", time.monotonic() + 120)
        client = Mock()
        client.claim.return_value = lease
        client.frames.return_value = [b"preview"]

        with patch.object(runner, "_infer_frames", return_value=result), \
                patch.object(runner, "MAX_COMPLETION_BYTES", limit):
            self.assertEqual(runner.run(client, Mock(), once=True), 0)

        client.complete.assert_called_once()
        self.assertEqual(len(client.complete.call_args.args[1]["faces"]), 1)

    def test_old_catalog_does_not_advertise_the_new_tuple(self):
        with TemporaryDirectory() as temp:
            manifest_path = Path(temp) / "profiles.json"
            manifest_path.write_text(json.dumps(catalog_rows_without_v2()), encoding="utf-8")
            profiles._catalog.cache_clear()
            try:
                with patch.object(profiles, "_manifest_path", return_value=manifest_path), \
                        patch.dict(os.environ, {"AI_PROFILES": "[]"}):
                    grants = {tuple(row["grant"][key] for key in ("task", "modelId", "modelRevision"))
                              for row in manifest()}
                    self.assertNotIn(KEY, grants)
            finally:
                profiles._catalog.cache_clear()

    def test_sample_grants_and_docker_select_v2_only(self):
        grants_path = ROOT / "worker/examples/real_models/grants.json"
        face_grants = [row for row in json.loads(grants_path.read_text(encoding="utf-8"))
                       if row["task"] == "face.analysis"]
        self.assertEqual(face_grants, [{"task": KEY[0], "modelId": KEY[1], "modelRevision": KEY[2]}])
        dockerfile = (ROOT / "worker/Dockerfile.real").read_text(encoding="utf-8")
        self.assertIn("/edgeface-release-v2.lock.json", dockerfile)
        self.assertNotIn("edgeface-release-v1", dockerfile)


if __name__ == "__main__":
    unittest.main()
