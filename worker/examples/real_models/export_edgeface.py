#!/usr/bin/env python3
"""Offline export of the official checkpoint. Publishes only after fixture equivalence."""

import argparse
import hashlib
import importlib.metadata
import json
import os
from pathlib import Path
import platform
import subprocess
import sys
from tempfile import TemporaryDirectory

from face_artifacts import (
    CHECKPOINT_SHA256, EDGEFACE_FILE, FIXTURE_FILE, FIXTURE_SHA256, LOCK_FILE,
    RELEASE_V2, YUNET_SHA256,
    lock_manifest, verified_bytes,
)
from face_pipeline import (
    CROP_SIZE, INPUT_NAME, OUTPUT_NAME,
    align_rgb, candidate, detect, detector_from_bytes, model_input, recognizer_from_bytes,
    unit_vector,
)

SOURCE_FILES = {
    "backbones/__init__.py": "f5b480e7bfa19214cc27b5fa092d2948dda444c9c3ea9edec726c02ea1f7884a",
    "backbones/timmfr.py": "5f2cec2f38c7f9c320abf12df86d7f46727e08c24e678cf668345473e5a40f12",
    "face_alignment/mtcnn_pytorch/src/align_trans.py": "30f31e4301a2409698fbbe836bd38699f86e9756b9d3bab8da9def898671505d",
    "face_alignment/mtcnn_pytorch/src/matlab_cp2tform.py": "688d50078fe3a0bc4a4ffd8130231274545baaf32a30b0d2e05a49f84c25e217",
}


def _verified_inputs(args, staging):
    for relative, digest in SOURCE_FILES.items():
        dest = staging / relative
        dest.parent.mkdir(parents=True, exist_ok=True)
        dest.write_bytes(verified_bytes(args.source / relative, digest))
    checkpoint = verified_bytes(args.checkpoint, CHECKPOINT_SHA256)
    yunet = verified_bytes(args.yunet, YUNET_SHA256)
    fixture = Path(__file__).resolve().parent / FIXTURE_FILE
    fixture_bytes = verified_bytes(fixture, FIXTURE_SHA256)
    return checkpoint, yunet, fixture_bytes


def export(args, staging):
    from io import BytesIO

    checkpoint, yunet, fixture_bytes = _verified_inputs(args, staging)
    import cv2
    import numpy as np
    import onnx
    from PIL import Image
    import torch
    from torchvision import transforms

    sys.path[:0] = [str(staging), str(staging / "face_alignment")]
    from backbones import get_model
    from mtcnn_pytorch.src.align_trans import get_reference_facial_points
    from mtcnn_pytorch.src.matlab_cp2tform import get_similarity_transform_for_cv2

    torch.set_num_threads(2)
    torch.set_num_interop_threads(1)
    torch.manual_seed(0)
    torch.use_deterministic_algorithms(True)
    model = get_model("edgeface_s_gamma_05").cpu().float().eval()
    model.load_state_dict(torch.load(BytesIO(checkpoint), map_location="cpu", weights_only=True), strict=True)

    with Image.open(BytesIO(fixture_bytes), formats=["WEBP"]) as image:
        rgb = np.array(image.convert("RGB"))
    rows = detect(detector_from_bytes(yunet), rgb)
    gray = cv2.cvtColor(rgb, cv2.COLOR_RGB2GRAY)
    faces = [] if rows is None else [item for row in rows if (item := candidate(row, gray)) is not None]
    if len(faces) != 1:
        raise ValueError("Approved reference fixture must contain exactly one valid YuNet observation")
    _, points = faces[0]
    template = get_reference_facial_points(default_square=True)
    # Ordered, validated YuNet landmarks use the non-reflective upstream similarity fit.
    matrix = get_similarity_transform_for_cv2(points.astype(np.float32), template, reflective=False)
    ref_crop = cv2.warpAffine(rgb, matrix, CROP_SIZE)
    transform = transforms.Compose([transforms.ToTensor(), transforms.Normalize([0.5] * 3, [0.5] * 3)])
    ref_input = transform(Image.fromarray(ref_crop)).unsqueeze(0)
    actual_input = model_input(align_rgb(rgb, points))
    # Permit only subpixel rounding differences at a few interpolation boundaries.
    if not np.allclose(actual_input, ref_input.numpy(), atol=8 / 255, rtol=0):
        raise ValueError("Fixture preprocessing differs from the pinned reference")

    payload = staging / EDGEFACE_FILE
    with torch.no_grad():
        reference = model(ref_input).numpy()
        torch.onnx.export(model, ref_input, str(payload), dynamo=False, opset_version=17, external_data=False,
                          input_names=[INPUT_NAME], output_names=[OUTPUT_NAME])
    onnx.checker.check_model(str(payload), full_check=True)
    onnx_bytes = payload.read_bytes()
    session = recognizer_from_bytes(onnx_bytes)
    actual, = session.run([OUTPUT_NAME], {INPUT_NAME: actual_input})
    for output in (reference, actual):
        unit_vector(output)
    if not np.allclose(actual, reference, atol=2e-4, rtol=1e-3):
        raise ValueError("Fixture ONNX embedding differs from the pinned PyTorch reference")


def export_once(args, staging):
    # A fresh interpreter isolates upstream imports and sets PyTorch interop threads once.
    script_dir = Path(__file__).resolve().parent
    code = (
        "import sys; from pathlib import Path; from types import SimpleNamespace; "
        "sys.path.insert(0, sys.argv[1]); from export_edgeface import export; "
        "source, checkpoint, yunet, staging = map(Path, sys.argv[2:]); "
        "export(SimpleNamespace(source=source, checkpoint=checkpoint, yunet=yunet), staging)"
    )
    subprocess.run([sys.executable, "-c", code, str(script_dir), str(args.source),
                    str(args.checkpoint), str(args.yunet), str(staging)], check=True)
    return staging / EDGEFACE_FILE


def publish_release(args):
    destination = args.release_dir
    release_lock = getattr(args, "release_lock", RELEASE_V2)
    if release_lock != RELEASE_V2:
        raise ValueError("Unknown EdgeFace release lock")
    lock_file = LOCK_FILE
    if os.path.lexists(destination):
        raise ValueError("Release destination already exists; refusing to replace pins")
    with TemporaryDirectory(prefix=".edgeface-export-", dir=destination.parent) as temp:
        root = Path(temp)
        payloads = []
        for name in ("first", "second"):
            staging = root / name
            staging.mkdir()
            payloads.append(export_once(args, staging))
        first, second = payloads
        digest = hashlib.sha256(first.read_bytes()).hexdigest()
        if hashlib.sha256(second.read_bytes()).hexdigest() != digest:
            raise ValueError("Independent fixture-gated exports produced different ONNX bytes")
        lock = root / lock_file
        lock.write_text(json.dumps(lock_manifest(digest, release_lock), sort_keys=True, indent=2) + "\n", encoding="utf-8")
        for path in (first, lock):
            path.chmod(0o444)
        # Reserve the destination exclusively, then publish the lock last as the completion marker.
        destination.mkdir(mode=0o700)
        published = []
        try:
            for path in (first, lock):
                target = destination / path.name
                os.link(path, target)
                published.append(target)
        except OSError:
            for target in reversed(published):
                target.unlink()
            destination.rmdir()
            raise
    return digest


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--source", type=Path, required=True, help="directory with the pinned upstream Python files")
    parser.add_argument("--checkpoint", type=Path, required=True)
    parser.add_argument("--yunet", type=Path, required=True)
    parser.add_argument("--release-dir", type=Path, required=True, help="new directory in a trusted build location")
    parser.add_argument("--release-lock", choices=(RELEASE_V2,), default=RELEASE_V2,
                        help="offline contract to publish; each run writes only a new, profile-specific lock")
    args = parser.parse_args()
    if (sys.implementation.name, sys.version_info[:2], sys.platform, platform.machine()) != (
        "cpython", (3, 12), "linux", "x86_64",
    ):
        parser.error("Use CPython 3.12 on Linux x86-64 for the pinned export environment")
    versions = Path(__file__).with_name("requirements-edgeface-export.txt").read_text().splitlines()
    for line in versions:
        if "==" in line and not line.startswith("#"):
            package, pin = line.split("==")
            try:
                installed = importlib.metadata.version(package)
            except importlib.metadata.PackageNotFoundError:
                installed = None
            if installed != pin:
                parser.error(f"Export requires {package}=={pin}")
    for key in ("OMP_NUM_THREADS", "OPENBLAS_NUM_THREADS", "MKL_NUM_THREADS", "BLIS_NUM_THREADS"):
        os.environ[key] = "1"
    try:
        digest = publish_release(args)
    except subprocess.CalledProcessError:
        parser.exit(1, "Export refused: an isolated fixture gate failed.\n")
    except ValueError as exc:
        parser.exit(1, f"Export refused: {exc}\n")
    except OSError:
        parser.exit(1, "Export refused: output directory is not writable or the artifact already exists.\n")
    lock_file = LOCK_FILE
    print(f"Both fixture gates passed: SHA-256 {digest}  {EDGEFACE_FILE}; lock: {lock_file}")


if __name__ == "__main__":
    main()
