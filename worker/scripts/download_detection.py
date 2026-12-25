#!/usr/bin/env python3
"""Download pinned, SHA-256-verified PP-OCRv6 Small + RTMDet-S CPU ONNX files.

Destination defaults to ``$NINE_MODELS/detection`` and otherwise
``~/.local/share/9drive/models/detection``. Only ONNX graphs and the pinned
PP-OCRv6 character dictionary are fetched; no remote code is executed, and
re-running verifies and skips files that already match their size and hash.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
from pathlib import Path
import sys
import urllib.request

MODEL_REVISION = "cpu-v1"
MODELS = (
    {
        "task": "image.ocr",
        "modelId": "paddleocr/PP-OCRv6_small",
        "modelRevision": MODEL_REVISION,
    },
    {
        "task": "image.object_detection",
        "modelId": "openmmlab/rtmdet-s",
        "modelRevision": MODEL_REVISION,
    },
)

DET_REPO = "PaddlePaddle/PP-OCRv6_small_det_onnx"
DET_REVISION = "28fe5895c24fd108c19eb3e8479f4ab385fbfc62"
DET_BASE_URL = f"https://huggingface.co/{DET_REPO}/resolve/{DET_REVISION}"

REC_REPO = "PaddlePaddle/PP-OCRv6_small_rec_onnx"
REC_REVISION = "b8f84f0b80c529de40b4fbb3544b84fa7233a513"
REC_BASE_URL = f"https://huggingface.co/{REC_REPO}/resolve/{REC_REVISION}"

PADDLEOCR_REPO = "PaddlePaddle/PaddleOCR"
PADDLEOCR_REVISION = "5cf92330404ea5860077b488557bdce2268e980e"
PADDLEOCR_DICT_URL = (
    f"https://raw.githubusercontent.com/{PADDLEOCR_REPO}/{PADDLEOCR_REVISION}/"
    "ppocr/utils/dict/ppocrv6_dict.txt"
)

RTMDET_REPO = "bukuroo/RTMDet-ONNX"
RTMDET_REVISION = "0aad4e073d3734576910b25ed7cbe81eb830e58c"
RTMDET_BASE_URL = f"https://huggingface.co/{RTMDET_REPO}/resolve/{RTMDET_REVISION}"

# (local filename, pinned URL, sha256, exact bytes)
FILES = (
    (
        "ppocrv6_small_det.onnx",
        f"{DET_BASE_URL}/inference.onnx",
        "d73e0058b7a8086bbd57f3d10b8bcd4ff95363f67e06e2762b5e814fe9c9410e",
        9880512,
    ),
    (
        "ppocrv6_small_rec.onnx",
        f"{REC_BASE_URL}/inference.onnx",
        "5435fd747c9e0efe15a96d0b378d5bd157e9492ed8fd80edf08f30d02fa24634",
        21159378,
    ),
    (
        "ppocrv6_dict.txt",
        PADDLEOCR_DICT_URL,
        "b5f2bfe2bdd9448429e3e82b51c789775d9b42f2403d082b00662eb77e401c5d",
        74947,
    ),
    (
        "rtmdet_s_coco.onnx",
        f"{RTMDET_BASE_URL}/rtmdet_s-coco.onnx",
        "22de7e20d483e69b1ed202beafe1d237b0e1d99d7ddb7c3d4895fb1036c3384d",
        40326517,
    ),
)


class DownloadError(Exception):
    """Safe, static download error (no upstream response details)."""


def default_models_dir() -> Path:
    root = os.environ.get("NINE_MODELS", "").strip()
    if root:
        return Path(root).expanduser() / "detection"
    return Path.home() / ".local/share/9drive/models/detection"


def sha256_of(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1 << 20), b""):
            digest.update(chunk)
    return digest.hexdigest()


def verify_file(path: Path, sha256: str, size: int) -> bool:
    try:
        return (
            path.is_file()
            and path.stat().st_size == size
            and sha256_of(path) == sha256
        )
    except OSError:
        return False


def download_file(
    url: str,
    destination: Path,
    sha256: str,
    size: int,
    *,
    opener=urllib.request.urlopen,
    timeout: float = 600,
) -> None:
    """Download one pinned file atomically, verifying exact size and hash."""
    destination = Path(destination)
    destination.parent.mkdir(parents=True, exist_ok=True)
    part = destination.with_name(destination.name + ".part")
    try:
        part.unlink(missing_ok=True)
    except OSError:
        raise DownloadError(f"could not clear temporary file for {destination.name}") from None

    digest = hashlib.sha256()
    received = 0
    request = urllib.request.Request(
        url, headers={"User-Agent": "9drive-detection-setup/1.0"})
    try:
        with opener(request, timeout=timeout) as response, part.open("wb") as output:
            status = getattr(response, "status", None)
            if status is not None and status != 200:
                raise DownloadError(f"unexpected HTTP status for {destination.name}")
            while True:
                chunk = response.read(1 << 20)
                if not chunk:
                    break
                received += len(chunk)
                if received > size:
                    raise DownloadError(
                        f"size mismatch for {destination.name}; refusing oversized download")
                digest.update(chunk)
                output.write(chunk)
        if received != size:
            raise DownloadError(f"size mismatch for {destination.name}")
        if digest.hexdigest() != sha256:
            raise DownloadError(f"checksum mismatch for {destination.name}")
        part.replace(destination)
    except DownloadError:
        try:
            part.unlink(missing_ok=True)
        except OSError:
            pass
        raise
    except Exception:
        try:
            part.unlink(missing_ok=True)
        except OSError:
            pass
        raise DownloadError(f"download failed for {destination.name}") from None


def download_all(
    models_dir: Path,
    *,
    files=FILES,
    opener=urllib.request.urlopen,
    timeout: float = 600,
) -> dict:
    root = Path(models_dir)
    root.mkdir(parents=True, exist_ok=True)
    installed = []
    for relative, url, sha256, size in files:
        destination = root / relative
        if verify_file(destination, sha256, size):
            print(f"skip (verified) {relative}", flush=True)
        else:
            print(f"GET {url} -> {destination}", flush=True)
            download_file(url, destination, sha256, size, opener=opener, timeout=timeout)
            if not verify_file(destination, sha256, size):
                raise DownloadError(f"post-download verification failed for {relative}")
            print(f"  ok {relative} ({size} bytes, sha256 verified)", flush=True)
        installed.append({
            "path": relative,
            "url": url,
            "sha256": sha256,
            "size": size,
        })

    manifest = {
        "models": [dict(item) for item in MODELS],
        "upstreams": {
            "ppocrv6Det": {"repository": DET_REPO, "revision": DET_REVISION},
            "ppocrv6Rec": {"repository": REC_REPO, "revision": REC_REVISION},
            "ppocrv6Dict": {
                "repository": PADDLEOCR_REPO,
                "revision": PADDLEOCR_REVISION,
            },
            "rtmdet": {"repository": RTMDET_REPO, "revision": RTMDET_REVISION},
        },
        "files": installed,
        "totalBytes": sum(item["size"] for item in installed),
    }
    temp_manifest = root / "manifest.json.part"
    try:
        temp_manifest.write_text(
            json.dumps(manifest, indent=2, sort_keys=True) + "\n", encoding="utf-8")
        temp_manifest.replace(root / "manifest.json")
    except OSError:
        try:
            temp_manifest.unlink(missing_ok=True)
        except OSError:
            pass
        raise DownloadError("could not write model manifest") from None
    return manifest


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--models-dir",
        default=None,
        help="model directory (default: $NINE_MODELS/detection or ~/.local/share/9drive/models/detection)",
    )
    args = parser.parse_args(argv)
    root = Path(args.models_dir).expanduser() if args.models_dir else default_models_dir()
    try:
        manifest = download_all(root)
    except DownloadError as error:
        print(f"error: {error}", file=sys.stderr, flush=True)
        return 1
    total = manifest["totalBytes"]
    print(f"models total: {total / 1e6:.1f} MB under {root}", flush=True)
    print(f"manifest: {root / 'manifest.json'}", flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
