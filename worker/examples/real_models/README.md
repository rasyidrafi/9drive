# Optional real-model worker example (Phase 2 proof)

Real small CPU models for **all six** 9Drive tasks, behind the unmodified
`nine_drive_worker` SDK plugin contract. Nothing in `nine_drive_worker/`,
the backend, or the frontend is changed. No Docker, database, or live
service is needed to prove the models run (`cli.py` / tests are offline).

> This does **not** tick the Phase 2 E box by itself: that box also needs the
> isolated E2E API run (upload → queue → worker → stored result). This
> directory provides the worker side of that proof; the E2E harness is
> orchestrated separately (see *Connecting to the isolated E2E API*).

## Tasks, models, and exact grants

Grants live in [`grants.json`](grants.json) — copy that array verbatim into
the worker enrollment so server grant, SDK env, and plugin dispatch agree.
All `modelId`/`modelRevision` values match `^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,95}$`
(backend `tasks.ts` + SDK); note `+` is not allowed, hence `5.5.0-1b1`.

| Task | modelId / modelRevision | Model (public weights) | Handler notes |
|---|---|---|---|
| `image.classification` | `opencv-zoo/mobilenetv2` / `2022apr-fp32` | OpenCV Zoo MobileNetV2 ONNX fp32 | top-5 ImageNet-1k folded into the taxonomy v1 hierarchy (e.g. `animal` → `cat`) |
| `image.embedding` | `xenova/clip-vit-base-patch32` / `quantized-6b7c52` | CLIP ViT-B/32 ONNX int8 vision | 512-d, L2-normalized |
| `image.object_detection` | `opencv-zoo/yolox-s` / `2022nov-fp32` | OpenCV Zoo YOLOX-S ONNX fp32 | COCO-80, NMS 0.35/0.5, normalized boxes |
| `face.analysis` | `opencv-zoo/yunet-sface` / `2023mar-2021dec` | YuNet detector + SFace recognizer ONNX | box+score+128-d vector per face (protocol max 512) |
| `image.ocr` | `tesseract-5.5.0/eng` / `5.5.0-1b1` | Tesseract 5.5.0 binary, eng | exact text, `--psm 6` |
| `image.caption` | `xenova/clip-vit-base-patch32` / `quantized-6b7c52` | CLIP ViT-B/32 ONNX int8 (retrieval) | best sentence from [`caption_bank.json`](caption_bank.json); zero-shot retrieval, **not** generation |

An independent second OCR engine (PP-OCRv3 detection + CRNN-EN recognition,
OpenCV Zoo ONNX) is downloaded too and exercised by the tests; it is
lowercase-only by charset design, so the shipped OCR grant uses Tesseract.
Both engines read the same fixture text (see `EVIDENCE.md`).

### Ground-truth fixture (public, no user data)

| Preview (`fixture/`) | Source | Expected |
|---|---|---|
| `cat-preview-384.webp` | Wikimedia Commons `Cat03.jpg` (Fir0002, GFDL/CC BY-SA) | classification ≈ `animal` → `cat`; detection ≈ cat; caption ≈ cat sentence |
| `face-preview-384.webp` | Wikimedia Commons `Albert_Einstein_Head.jpg` (public domain) | 1 face |
| `text-preview-384.webp` | rendered locally (DejaVu Sans Bold) | `HELLO 9DRIVE` / `REAL MODEL TEST` |

Provenance + SHA-256 for originals and previews: `fixture/SOURCES.json`,
`fixture/manifest.json`. Originals are **not** committed here as binaries;
`setup_models.py` re-downloads them pinned by hash (see `.gitignore`).

## Quick start (offline proof, no server)

```bash
cd 9drive/worker/examples/real_models

# 1) isolated venv (uv + CPython 3.12, ~360 MB) — no sudo, no system pip
export UV_CACHE_DIR=/tmp/9drive-real-models/uv-cache
export UV_PYTHON_INSTALL_DIR=/tmp/9drive-real-models/uv-python
./setup_venv.sh /tmp/9drive-real-models/venv-ref

# 2) pinned weights + fixture originals (~270 MB models) + Tesseract debs (extracted, not installed)
python3 setup_models.py \
  --models-dir /tmp/9drive-real-models/models \
  --fixture-dir fixture/originals \
  --tesseract-debs /tmp/9drive-real-models/tess-debs

# 3) build previews
python3 build_fixture.py   # uses the venv python if PIL is missing: /tmp/9drive-real-models/venv-ref/bin/python build_fixture.py

# 4) run all six tasks offline
export NINE_DRIVE_REAL_MODELS_DIR=/tmp/9drive-real-models/models
export NINE_DRIVE_TESSERACT_BIN=/tmp/9drive-real-models/tess-root/usr/bin/tesseract
export NINE_DRIVE_TESSDATA_PREFIX=/tmp/9drive-real-models/tess-root/usr/share/tesseract-ocr/5/tessdata
export LD_LIBRARY_PATH=/tmp/9drive-real-models/tess-root/usr/lib/x86_64-linux-gnu
PYTHONPATH="$PWD/../../:$PWD" /tmp/9drive-real-models/venv-ref/bin/python cli.py

# 5) tests
PYTHONPATH="$PWD/../../:$PWD" /tmp/9drive-real-models/venv-ref/bin/python -m unittest tests.test_plugin -v
```

`build_fixture.py` needs Pillow; if the system python lacks it, run it with
the venv python (step 3 note). `cli.py` inserts `worker/` and this directory
into `sys.path` itself, so the `PYTHONPATH` above is only belt-and-braces.

## Isolated upload-to-MySQL test

From `9drive/` with Docker Compose and BuildKit, use a dedicated directory
containing **only** these public weights. It is sent as a build context to
the Docker daemon. No host Python environment or system Tesseract is needed.

```bash
export NINE_DRIVE_REAL_MODELS_DIR="$(mktemp -d)"
python3 worker/examples/real_models/setup_models.py --models-dir "$NINE_DRIVE_REAL_MODELS_DIR" --skip-fixture
bash e2e/run.sh real
```

The test uploads the three WebP fixtures via the resumable API with scoped
consent, enrolls one SDK worker over TLS using `grants.json`, and checks
nonempty results for all six tasks directly in the disposable MySQL instance.
Credentials stay in tmpfs. Only this optional test image contains weights.

## Files

| File | Purpose |
|---|---|
| `real_models.py` | plugin (`process(preview, job)`), dispatch on exact triple |
| `grants.json` | the six enrollment grants (single source of truth) |
| `caption_bank.json` | fixed CLIP retrieval bank for `image.caption` |
| `setup_models.py` | pinned, hash-verified downloads (weights, fixture, Tesseract debs) |
| `setup_venv.sh` | isolated CPython 3.12 venv via uv |
| `build_fixture.py` | originals/text → 384px WebP previews + manifest |
| `cli.py` | offline all-six runner (SDK-validated output) |
| `requirements-real.txt` | pinned pip deps for the venv |
| `tests/test_plugin.py` | unittest suite (heavy tests skip without weights) |
| `EVIDENCE.md` | versions, hashes, timings, exact outputs, commands |
| `fixture/SOURCES.json` | fixture provenance + licenses |

Model weights, venvs, extracted debs, and credentials are **not** committed
(see `.gitignore`); they are re-creatable with the commands above within the
3 GB disk budget (~1.2 GB total for venv+cache+models+debs under `/tmp`).

## Security notes

- Weights are fetched over HTTPS from `media.githubusercontent.com`
  (opencv/opencv_zoo @ `48b10fa5…`), `huggingface.co/Xenova/clip-vit-base-patch32`
  @ `6b7c5237…`, `upload.wikimedia.org`, and Debian trixie mirrors; every file
  is SHA-256-verified before use. No pickle/`trust_remote_code` paths exist:
  ONNX graphs + a native Tesseract binary only.
- Tesseract reads an in-memory PNG from stdin with
  a 120 s timeout; no shell is involved (`subprocess.run` arg list).
- The plugin never logs preview bytes or results, never follows job-provided
  URLs, and raises `PluginError("TEMPORARY")` (not a fake result) when weights
  are missing.
