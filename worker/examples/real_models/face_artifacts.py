"""Shared release lock contract for the offline exporter and face runtime."""

import hashlib
import json
from pathlib import Path
import re

YUNET_FILE = "face_detection_yunet_2023mar.onnx"
YUNET_SHA256 = "8f2383e4dd3cfbb4553ea8718107fc0423210dc964f9f4280604804ed2552fa4"
EDGEFACE_FILE = "edgeface_s_gamma_05.onnx"
CHECKPOINT_SHA256 = "dc59abda2e8580399fd115a1eeb07e1f21156196db604b884407bcf0f17efb07"
FIXTURE_FILE = "fixture/face-preview-384.webp"
FIXTURE_SHA256 = "ef2b64dd45cae838164ae2a9349777272e173e89bbcd9a78ef54231b4fa1216e"
LOCK_FILE = "edgeface-release-v2.lock.json"
RELEASE_LOCK = Path(__file__).resolve().with_name(LOCK_FILE)
RELEASE_V2 = "edgeface-release-v2"


class ArtifactError(ValueError):
    """Safe local artifact diagnostic; never an inference payload."""


def verified_bytes(path: Path, expected: str) -> bytes:
    try:
        data = path.read_bytes()
    except OSError:
        raise ArtifactError(f"Missing or unreadable artifact: {path.name}") from None
    if hashlib.sha256(data).hexdigest() != expected:
        raise ArtifactError(f"SHA-256 mismatch: {path.name}")
    return data


def lock_manifest(onnx_sha256, release_lock=RELEASE_V2):
    if release_lock != RELEASE_V2:
        raise ValueError("Unknown EdgeFace release lock")
    manifest = {
        "schema": "9drive-face-release-lock-v2",
        "pipeline": "yunet23mar-edgeface-s-gamma-v2",
        "model_id": "nine-drive/yunet-edgeface-s-gamma",
        "rendition": "oriented-stripped-webp-no-upscale-1536-v1",
        "sampling": "face-adaptive-v2",
        "alignment": "yunet-five-landmark-square-nonreflective-112-v1",
        "preprocessing": "rgb-chw-fp32-div255-mean0.5-std0.5",
        "output": "float32-512-l2",
        "source_revision": "ba955538e06a03249ce4f6a3217a1031b44b631f",
        "checkpoint_revision": "a1c171036159e94bd4c766088370a37d0899d31f",
        "checkpoint_sha256": CHECKPOINT_SHA256,
        "detector_revision": "f12e12798e8314f7c074a6656816c048dcc95b7a",
        "detector_sha256": YUNET_SHA256,
        "fixture_file": FIXTURE_FILE,
        "fixture_sha256": FIXTURE_SHA256,
        "exporter_contract": "9drive-edgeface-cpu-fp32-opset17-fixture-equivalence-double-export-v2",
        "onnx_file": EDGEFACE_FILE,
        "onnx_sha256": onnx_sha256,
    }
    return manifest


def _unique_keys(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError("Duplicate lock key")
        result[key] = value
    return result


def release_digest(release_lock=RELEASE_V2) -> str:
    if release_lock == RELEASE_V2:
        lock_path = RELEASE_LOCK
    else:
        raise ArtifactError("Unknown trusted EdgeFace release lock")
    try:
        with lock_path.open("rb") as stream:
            data = stream.read(4097)
    except OSError:
        raise ArtifactError("Missing or unreadable trusted EdgeFace release lock") from None
    try:
        if len(data) > 4096:
            raise ValueError("Oversized lock")
        manifest = json.loads(data.decode("utf-8"), object_pairs_hook=_unique_keys)
        digest = manifest.get("onnx_sha256") if isinstance(manifest, dict) else None
        if not isinstance(digest, str) or not re.fullmatch(r"[0-9a-f]{64}", digest):
            raise ValueError("Invalid digest")
        if manifest != lock_manifest(digest, release_lock):
            raise ValueError("Unexpected lock fields")
    except (ValueError, RecursionError):
        raise ArtifactError("Invalid trusted EdgeFace release lock") from None
    return digest
