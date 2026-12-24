#!/usr/bin/env python3
"""Download pinned public model weights + fixture originals, verify SHA-256.

No code is executed from downloads: only .onnx weight files, JSON/text
tokenizer files, JPEG fixture originals, and (optionally) Debian .deb
packages for Tesseract are fetched. Tesseract debs are extracted (never
installed system-wide) only when --tesseract-debs is given.

Usage:
  python3 setup_models.py [--models-dir DIR] [--fixture-dir DIR]
                          [--tesseract-debs DIR] [--skip-fixture]

Defaults write under this directory: models/ and fixture/originals/.
Re-running re-downloads nothing that already matches its SHA-256.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import shutil
import subprocess
import sys
import urllib.request
from pathlib import Path

HERE = Path(__file__).resolve().parent

ZOO = "https://media.githubusercontent.com/media/opencv/opencv_zoo/main/models"
HF_CLIP_REV = "6b7c523703ae26e39be4b03774966f8571c7f523"
HF_CLIP = f"https://huggingface.co/Xenova/clip-vit-base-patch32/resolve/{HF_CLIP_REV}"
MOBILENET_PY = (
    "https://raw.githubusercontent.com/opencv/opencv_zoo/main/models/"
    "image_classification_mobilenet/mobilenet.py"
)

# (relative dest under models-dir, url, sha256, bytes)
MODELS = [
    ("image_classification_mobilenetv2_2022apr.onnx",
     f"{ZOO}/image_classification_mobilenet/image_classification_mobilenetv2_2022apr.onnx",
     "c0c3f76d93fa3fd6580652a45618618a220fced18babf65774ed169de0432ad5", 13964571),
    ("object_detection_yolox_2022nov.onnx",
     f"{ZOO}/object_detection_yolox/object_detection_yolox_2022nov.onnx",
     "c5c2d13e59ae883e6af3b45daea64af4833a4951c92d116ec270d9ddbe998063", 35858002),
    ("face_detection_yunet_2023mar.onnx",
     f"{ZOO}/face_detection_yunet/face_detection_yunet_2023mar.onnx",
     "8f2383e4dd3cfbb4553ea8718107fc0423210dc964f9f4280604804ed2552fa4", 232589),
    ("face_recognition_sface_2021dec.onnx",
     f"{ZOO}/face_recognition_sface/face_recognition_sface_2021dec.onnx",
     "0ba9fbfa01b5270c96627c4ef784da859931e02f04419c829e83484087c34e79", 38696353),
    ("text_detection_en_ppocrv3_2023may.onnx",
     f"{ZOO}/text_detection_ppocr/text_detection_en_ppocrv3_2023may.onnx",
     "03f550c6b406fda8bf54bd8327815f6c7e2edd98cea02348c93d879254366587", 2423490),
    ("text_recognition_CRNN_EN_2021sep.onnx",
     f"{ZOO}/text_recognition_crnn/text_recognition_CRNN_EN_2021sep.onnx",
     "a84b1f6e11a65c2d733cb0cc1f014aae3f99051e3f11447dc282faa678eee544", 33823087),
    ("clip/onnx/vision_model_quantized.onnx",
     f"{HF_CLIP}/onnx/vision_model_quantized.onnx",
     "583fd1110a514667812fee7d684952aaf82a99b959760c8d7dca7e0ab9839299", 89117001),
    ("clip/onnx/text_model_quantized.onnx",
     f"{HF_CLIP}/onnx/text_model_quantized.onnx",
     "73baab855d406190da9faa498cfedf65f15cf309f4cc7385b7b032e6d08e5c3a", 64504507),
    ("clip/config.json", f"{HF_CLIP}/config.json",
     "493ef57ff783e42d1530c91b53469b7fdf8db8a9c1408e86998fcb7899a4f495", 4524),
    ("clip/tokenizer.json", f"{HF_CLIP}/tokenizer.json",
     "f7f3b7af117d467b58374797691a6438d3e6b9e9cef800dfd5dced7f697a90cd", 2224119),
    ("clip/tokenizer_config.json", f"{HF_CLIP}/tokenizer_config.json",
     "60ba2912bc6344c94bc16bbdec27fa1209409167b6f2fdf3cfe9e65462ea3967", 775),
    ("clip/vocab.json", f"{HF_CLIP}/vocab.json",
     "5047b556ce86ccaf6aa22b3ffccfc52d391ea4accdab9c2f2407da5b742d4363", 862328),
    ("clip/merges.txt", f"{HF_CLIP}/merges.txt",
     "9fd691f7c8039210e0fced15865466c65820d09b63988b0174bfe25de299051a", 524619),
    ("clip/special_tokens_map.json", f"{HF_CLIP}/special_tokens_map.json",
     "c4864a9376a8401918425bed71fc14fc0e81f9b59ec45c1cf96cccb2df508eac", 472),
    ("clip/preprocessor_config.json", f"{HF_CLIP}/preprocessor_config.json",
     "6f638fb9401a6d6296feff533ee7efe657b787c49f954f82f5906b36ef2a1b1f", 520),
]

# Public-domain / freely-licensed Wikimedia Commons originals (no user data).
FIXTURE = [
    # Cat03.jpg, Fir0002, GFDL 1.2+ / CC BY-SA 3.0 (see fixture/README + SOURCES.json)
    ("cat.jpg",
     "https://upload.wikimedia.org/wikipedia/commons/3/3a/Cat03.jpg",
     "ec8ff0a6954a5f54e4ad246f0a788d076f675e457bca16a04248718cca3fe631", 279603),
    # Albert_Einstein_Head.jpg, Public domain (US federal / pre-1923 portrait provenance per Commons)
    ("face.jpg",
     "https://upload.wikimedia.org/wikipedia/commons/d/d3/Albert_Einstein_Head.jpg",
     "855317ee9e69adf8fe7ae6428bf286515baa4afc77fe31a260564998ee8571f8", 2309396),
]

# Debian trixie amd64 packages needed to run Tesseract without root.
TESSERACT_DEBS = [
    "tesseract-ocr_5.5.0-1+b1_amd64.deb",
    "tesseract-ocr-eng_1%3a4.1.0-2_all.deb",
    "libtesseract5_5.5.0-1+b1_amd64.deb",
    "libleptonica6_1.84.1-4_amd64.deb",
    "libarchive13t64_3.7.4-4+deb13u1_amd64.deb",
]
TESSERACT_DEB_SHA256 = {
    "tesseract-ocr_5.5.0-1+b1_amd64.deb": "9075f944564f5e567f77b218696530125cf2cf70ee64b497df3d5173bf422c7e",
    "tesseract-ocr-eng_1%3a4.1.0-2_all.deb": "9242d054563262398f8cf41fbd96fcc72f9dde70db16de18539882a6cff74f9d",
    "libtesseract5_5.5.0-1+b1_amd64.deb": "3261b2b3e1d6f5207512b93f531ef4b531f4160890b8e5cf4e65b989f6ba3ceb",
    "libleptonica6_1.84.1-4_amd64.deb": "e1f5fbc6fb616f5912b3cd843031ffe8e3a4fc1d0aa021b5858922c5c3655ac9",
    "libarchive13t64_3.7.4-4+deb13u1_amd64.deb": "12e06195a899e8db371803ed70111fc7302573d3ed84e967d3d48ef2d543ace8",
}


def sha256_of(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as fh:
        for chunk in iter(lambda: fh.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def fetch(url: str, dest: Path, sha256: str, size: int) -> None:
    dest.parent.mkdir(parents=True, exist_ok=True)
    if dest.is_file() and dest.stat().st_size == size and sha256_of(dest) == sha256:
        print(f"skip (verified) {dest.name}")
        return
    print(f"GET {url} -> {dest}")
    req = urllib.request.Request(url, headers={"User-Agent": "9drive-real-models-setup/1.0"})
    tmp = dest.with_suffix(dest.suffix + ".part")
    with urllib.request.urlopen(req, timeout=600) as resp, tmp.open("wb") as out:
        shutil.copyfileobj(resp, out, length=1 << 20)
    if tmp.stat().st_size != size or sha256_of(tmp) != sha256:
        tmp.unlink(missing_ok=True)
        raise SystemExit(f"checksum/size mismatch for {dest}; refusing to keep it")
    tmp.replace(dest)
    print(f"  ok {dest.name} ({size} bytes, sha256 verified)")


def fetch_imagenet_labels(models_dir: Path) -> None:
    dest = models_dir / "imagenet1k_labels.txt"
    req = urllib.request.Request(MOBILENET_PY, headers={"User-Agent": "9drive-real-models-setup/1.0"})
    with urllib.request.urlopen(req, timeout=120) as resp:
        text = resp.read().decode("utf-8")
    start = text.index("LABELS_IMAGENET_1K = '''") + len("LABELS_IMAGENET_1K = '''")
    end = text.index("'''", start)
    labels = text[start:end].strip().splitlines()
    if len(labels) != 1000:
        raise SystemExit(f"expected 1000 ImageNet labels, got {len(labels)}")
    dest.parent.mkdir(parents=True, exist_ok=True)
    payload = ("\n".join(labels) + "\n").encode("utf-8")
    if hashlib.sha256(payload).hexdigest() != '0df974a6fdfba8f5bbb7510f1794a7865206e887f0730a498f548fe48b28f933':
        raise SystemExit('ImageNet label checksum mismatch')
    dest.write_bytes(payload)
    print(f"wrote {dest} (1000 labels from OpenCV Zoo mobilenet.py)")


def fetch_tesseract(deb_dir: Path) -> None:
    """Download (not install) the 5 pinned .debs via apt if available."""
    deb_dir.mkdir(parents=True, exist_ok=True)
    if not TESSERACT_DEBS or not all(
        (deb_dir / n).is_file() and sha256_of(deb_dir / n) == TESSERACT_DEB_SHA256[n]
        for n in TESSERACT_DEBS
    ):
        if shutil.which("apt-get") is None:
            raise SystemExit("apt-get not found; install tesseract-ocr manually and set NINE_DRIVE_TESSERACT_BIN")
        pkgs = ["tesseract-ocr", "tesseract-ocr-eng", "libtesseract5", "libleptonica6", "libarchive13t64"]
        subprocess.run(["apt-get", "download", *pkgs], cwd=deb_dir, check=True)
    for name in TESSERACT_DEBS:
        path = deb_dir / name
        if not path.is_file() or sha256_of(path) != TESSERACT_DEB_SHA256[name]:
            raise SystemExit(f"Tesseract deb checksum mismatch: {name}")
        print(f"verified {name}")
    root = deb_dir.parent / "tess-root"
    root.mkdir(parents=True, exist_ok=True)
    for name in TESSERACT_DEBS:
        subprocess.run(["dpkg-deb", "-x", str(deb_dir / name), str(root)], check=True)
    print(f"extracted Tesseract tree -> {root} (no system install)")


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--models-dir", default=str(HERE / "models"))
    ap.add_argument("--fixture-dir", default=str(HERE / "fixture" / "originals"))
    ap.add_argument("--tesseract-debs", default=None,
                    help="also download+extract Tesseract 5.5.0 debs here (parent gets tess-root/)")
    ap.add_argument("--skip-fixture", action="store_true")
    args = ap.parse_args()

    models_dir = Path(args.models_dir)
    for rel, url, sha, size in MODELS:
        fetch(url, models_dir / rel, sha, size)
    fetch_imagenet_labels(models_dir)

    if not args.skip_fixture:
        fixture_dir = Path(args.fixture_dir)
        for name, url, sha, size in FIXTURE:
            fetch(url, fixture_dir / name, sha, size)

    if args.tesseract_debs:
        fetch_tesseract(Path(args.tesseract_debs))

    total = sum(p.stat().st_size for p in models_dir.rglob("*") if p.is_file())
    print(f"models total: {total / 1e6:.1f} MB under {models_dir}")
    print(json.dumps({"models_dir": str(models_dir), "fixture_dir": args.fixture_dir}, indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())
