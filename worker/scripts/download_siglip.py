#!/usr/bin/env python3
"""Download pinned, hash-verified SigLIP 2 Base patch16-224 CPU int8 assets.

Model grant triple: google/siglip2-base-patch16-224 / cpu-v1 (classification
and 768-d image embedding).  Weights come from the public ONNX conversion of
the same base checkpoint, pinned to a concrete commit and SHA-256.  Only the
int8 vision and text towers plus tokenizer/config files are downloaded.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
from pathlib import Path
import sys
import tempfile
from urllib.request import Request, urlopen

MODEL_ID = "google/siglip2-base-patch16-224"
MODEL_REVISION = "cpu-v1"
SOURCE_REPO = "onnx-community/siglip2-base-patch16-224-ONNX"
SOURCE_REVISION = "dedd1e35000301332db9d8d769b3c0f9d5af72ad"
BASE_REVISION = "75de2d55ec2d0b4efc50b3e9ad70dba96a7b2fa2"
# Learned SigLIP sigmoid calibration from the base safetensors checkpoint.
LOGIT_SCALE_RAW = 4.724453449249268
LOGIT_BIAS_RAW = -16.771724700927734

# (source path in upstream repo, local filename, exact bytes, sha256)
ASSETS = (
    (
        "onnx/vision_model_int8.onnx",
        "vision_model_int8.onnx",
        94553333,
        "0dd31785a2713f1113ef2272472165c69d580473dae38d7b47568ac587795e70",
    ),
    (
        "onnx/text_model_int8.onnx",
        "text_model_int8.onnx",
        283438275,
        "3a0603d3a00c05a80a6ded4743c16aaac7b1e62cdcc7e362e7ce418659b96400",
    ),
    (
        "tokenizer.json",
        "tokenizer.json",
        34363039,
        "cb9140fae3ac5122c972d37adf83e1248471a38147ad76f8215c8872c6fd8322",
    ),
    (
        "tokenizer_config.json",
        "tokenizer_config.json",
        47240,
        "7c3a247599e741bceba1a3fe0285aea88d1044dc1fad2caa1e48cdd9fd25f630",
    ),
    (
        "special_tokens_map.json",
        "special_tokens_map.json",
        636,
        "baec30ea10906f16adb8c18af7a34023002c1746542612b8b41c9f09e1351351",
    ),
    (
        "preprocessor_config.json",
        "preprocessor_config.json",
        394,
        "9b36b57ebaf20f09bf4c22100ccc21877ea6bfe5aead0c00c59f8af8ccefacfc",
    ),
    (
        "config.json",
        "config.json",
        435,
        "e43a9f7692d3819886a82cb2097048258d444f123c67d37ec825f9345b019cf2",
    ),
    (
        "quantize_config.json",
        "quantize_config.json",
        310,
        "9b60b5877b9a1687b5cddbc06124a974cb7536af9dbf5295279bf73c3823170c",
    ),
)


def default_dir() -> Path:
    root = os.environ.get("NINE_MODELS", "").strip()
    if root:
        return Path(root).expanduser() / "siglip"
    return Path.home() / ".local" / "share" / "9drive" / "models" / "siglip"


def _digest(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def _matches(path: Path, size: int, sha256: str) -> bool:
    try:
        return path.is_file() and path.stat().st_size == size and _digest(path) == sha256
    except OSError:
        return False


def verify(directory: Path, *, quiet: bool = False) -> None:
    missing = []
    for source_path, name, size, sha256 in ASSETS:
        path = directory / name
        if not _matches(path, size, sha256):
            missing.append(name)
        elif not quiet:
            print(f"ok {name} ({size} bytes)", flush=True)
    manifest = directory / "manifest.json"
    if not manifest.is_file():
        missing.append("manifest.json")
    else:
        try:
            doc = json.loads(manifest.read_text(encoding="utf-8"))
            expected_names = [name for _, name, _, _ in ASSETS]
            if doc.get("sourceRevision") != SOURCE_REVISION or \
                    [item.get("path") for item in doc.get("files", [])] != expected_names:
                raise ValueError
        except (OSError, ValueError, AttributeError):
            missing.append("manifest.json")
    if missing:
        raise RuntimeError("Missing or invalid SigLIP files: " + ", ".join(missing))


def _download(source_path: str, name: str, size: int, sha256: str, directory: Path, *, force: bool) -> None:
    target = directory / name
    if not force and _matches(target, size, sha256):
        print(f"cached {name}", flush=True)
        return
    url = f"https://huggingface.co/{SOURCE_REPO}/resolve/{SOURCE_REVISION}/{source_path}"
    request = Request(url, headers={"User-Agent": "9drive-siglip-downloader/1"})
    print(f"fetch {name} ({size} bytes)", flush=True)
    fd, temporary = tempfile.mkstemp(prefix=f".{name}.", suffix=".part", dir=directory)
    partial = Path(temporary)
    try:
        with os.fdopen(fd, "wb") as output, urlopen(request, timeout=120) as response:
            if getattr(response, "status", None) != 200:
                raise RuntimeError(f"Unexpected HTTP status for {name}.")
            total = 0
            digest = hashlib.sha256()
            while True:
                chunk = response.read(1024 * 1024)
                if not chunk:
                    break
                total += len(chunk)
                if total > size:
                    raise RuntimeError(f"Oversized download for {name}.")
                digest.update(chunk)
                output.write(chunk)
            output.flush()
            os.fsync(output.fileno())
        if total != size:
            raise RuntimeError(f"Size mismatch for {name}: got {total}, expected {size}.")
        actual = digest.hexdigest()
        if actual != sha256:
            raise RuntimeError(f"SHA-256 mismatch for {name}: got {actual}, expected {sha256}.")
        os.replace(partial, target)
    except Exception:
        try:
            partial.unlink()
        except OSError:
            pass
        raise


def download(directory: Path, *, force: bool = False) -> None:
    directory = directory.expanduser()
    directory.mkdir(parents=True, exist_ok=True)
    for source_path, name, size, sha256 in ASSETS:
        _download(source_path, name, size, sha256, directory, force=force)
    manifest = {
        "modelId": MODEL_ID,
        "modelRevision": MODEL_REVISION,
        "format": "onnx-int8",
        "sourceRepo": SOURCE_REPO,
        "sourceRevision": SOURCE_REVISION,
        "baseModel": MODEL_ID,
        "baseRevision": BASE_REVISION,
        "logitScaleRaw": LOGIT_SCALE_RAW,
        "logitBiasRaw": LOGIT_BIAS_RAW,
        "files": [
            {
                "path": name,
                "sourcePath": source_path,
                "bytes": size,
                "sha256": sha256,
            }
            for source_path, name, size, sha256 in ASSETS
        ],
    }
    temporary = directory / ".manifest.json.tmp"
    temporary.write_text(json.dumps(manifest, indent=2, sort_keys=True) + "\n", encoding="utf-8")
    os.replace(temporary, directory / "manifest.json")
    verify(directory, quiet=True)
    print(f"verified {len(ASSETS)} files in {directory}", flush=True)


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, default=default_dir(),
                        help="Target directory (default: $NINE_MODELS/siglip or ~/.local/share/9drive/models/siglip)")
    parser.add_argument("--check", action="store_true", help="Verify existing files without downloading.")
    parser.add_argument("--force", action="store_true", help="Re-download even when local hashes match.")
    args = parser.parse_args(argv)
    try:
        if args.check:
            verify(args.output.expanduser())
            print(f"verified {args.output.expanduser()}", flush=True)
        else:
            download(args.output, force=args.force)
    except Exception as error:
        print(f"SigLIP download failed: {error}", file=sys.stderr, flush=True)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
