#!/usr/bin/env python3
"""Download pinned, SHA-256-verified Florence-2 Base CPU ONNX files.

Destination defaults to ``$NINE_MODELS/florence`` and otherwise
``~/.local/share/9drive/models/florence``. Files come from the pinned
``onnx-community/Florence-2-base`` ONNX conversion of
``microsoft/Florence-2-base`` at an immutable revision. Only the quantized
ONNX Runtime graphs and small config/tokenizer files are fetched; no remote
code is executed, and re-running skips files that already match their hash.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
from pathlib import Path
import sys
import urllib.request

MODEL_ID = "microsoft/Florence-2-base"
MODEL_REVISION = "cpu-v1"

UPSTREAM_REPO = "onnx-community/Florence-2-base"
UPSTREAM_REVISION = "d59e079711c57174f29265539fb4cc9f0f335916"
UPSTREAM_BASE_REPO = "microsoft/Florence-2-base"
UPSTREAM_BASE_REVISION = "5ca5edf5bd017b9919c05d08aebef5e4c7ac3bac"
BASE_URL = (
    f"https://huggingface.co/{UPSTREAM_REPO}/resolve/{UPSTREAM_REVISION}"
)

# (relative path, pinned URL, sha256, exact bytes)
FILES = (
    (
        "config.json",
        f"{BASE_URL}/config.json",
        "74efbe2299e13cfcc9e083861eae4a943d76f784ddd595d85e779d189cf0a574",
        5447,
    ),
    (
        "generation_config.json",
        f"{BASE_URL}/generation_config.json",
        "25dc666f44506e0a63f5de2d191e5809b251527b282ff4951fad9840556407b3",
        297,
    ),
    (
        "preprocessor_config.json",
        f"{BASE_URL}/preprocessor_config.json",
        "c892857e34a7082284983a7717717d39c9bf7e574f1f41d80d4c918c97502efa",
        2673,
    ),
    (
        "tokenizer.json",
        f"{BASE_URL}/tokenizer.json",
        "d69dcdb2323e124ac4f800cb9863ddccea0d7bb11e16125e8df3bd60f2f8aeac",
        2297961,
    ),
    (
        "onnx/vision_encoder_quantized.onnx",
        f"{BASE_URL}/onnx/vision_encoder_quantized.onnx",
        "56351a93ecfb61a0384dc63c130cc5bdeea8de1a85f172e109821c7cc956be5a",
        93788276,
    ),
    (
        "onnx/encoder_model_quantized.onnx",
        f"{BASE_URL}/onnx/encoder_model_quantized.onnx",
        "a0459867dc116e8e49f53073e368e45c21169d0b0dd7dc350abed06926e0d835",
        43651493,
    ),
    (
        "onnx/embed_tokens_quantized.onnx",
        f"{BASE_URL}/onnx/embed_tokens_quantized.onnx",
        "8818c58a214e53bf7e22c48bb4674c2fa3112b9539c3ce4075a2eac797b1ef74",
        39390496,
    ),
    (
        "onnx/decoder_model_merged_quantized.onnx",
        f"{BASE_URL}/onnx/decoder_model_merged_quantized.onnx",
        "7ffecf4dd98784308878fd52a7f95ed64f5ed025b4785f6f105450be8fe2be04",
        98177854,
    ),
)


class DownloadError(Exception):
    """Safe, static download error (no upstream response details)."""


def default_models_dir() -> Path:
    root = os.environ.get("NINE_MODELS", "").strip()
    if root:
        return Path(root).expanduser() / "florence"
    return Path.home() / ".local/share/9drive/models/florence"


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
    opener=None,
    timeout: float = 600,
) -> None:
    """Download one pinned file atomically, verifying exact size and hash."""
    if opener is None:
        opener = urllib.request.urlopen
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
        url, headers={"User-Agent": "9drive-florence-setup/1.0"})
    try:
        with opener(request, timeout=timeout) as response, part.open("wb") as output:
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
    files=None,
    opener=None,
    timeout: float = 600,
) -> dict:
    if files is None:
        files = FILES
    if opener is None:
        opener = urllib.request.urlopen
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
        "modelId": MODEL_ID,
        "modelRevision": MODEL_REVISION,
        "upstream": {
            "repository": UPSTREAM_REPO,
            "revision": UPSTREAM_REVISION,
            "baseRepository": UPSTREAM_BASE_REPO,
            "baseRevision": UPSTREAM_BASE_REVISION,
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
        help="model directory (default: $NINE_MODELS/florence or ~/.local/share/9drive/models/florence)",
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
