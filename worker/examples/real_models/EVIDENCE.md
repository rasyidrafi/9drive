# EVIDENCE — Phase 2 E real-model proof (worker side)

All numbers below were measured CPU-only on the host that built this
directory (Debian 13 trixie, 8 cores, 54 GiB RAM; no GPU, no Docker, no DB,
no live 9Drive server). Commands are copy-paste reproducible; outputs are
trimmed only where noted (vector heads). No synthetic substitution: every
result came from the named public weights running on the preview bytes.

## Environment versions

| Component | Version | Source |
|---|---|---|
| CPython (venv) | 3.12.16 (uv-managed CPython) | `uv venv --python 3.12 --seed` |
| uv | 0.14.0 | mise install |
| onnxruntime | 1.32.0 | PyPI wheel |
| opencv-python-headless | 5.1.0.95 (`cv2.__version__` 5.1.0) | PyPI wheel |
| Pillow | 13.0.0 | PyPI wheel |
| numpy | 2.5.5 | PyPI wheel |
| tokenizers | 0.22.2 (pinned; 1.0.0 lacks `Tokenizer.encode`) | PyPI wheel |
| huggingface-hub | 1.33.0 | transitive pin (setup) |
| Tesseract | 5.5.0 (leptonica 1.84.1) | Debian trixie `tesseract-ocr 5.5.0-1+b1`, extracted `.deb`s, never installed |
| SDK | Phase 2 `nine_drive_worker` with task-specific renditions | `python3 -m unittest discover -s tests` → 10 tests OK |

System python is 3.13.5 without pip; all model work ran in the isolated
venv above (`requirements-real.txt`).

## Models pinned (SHA-256 verified)

Source repos: `opencv/opencv_zoo@48b10fa505aeb51fbd127fc60a5c660040e823b7`
(2026-10-20) via `media.githubusercontent.com`; `Xenova/clip-vit-base-patch32
@6b7c523703ae26e39be4b03774966f8571c7f523` via `huggingface.co` resolve-pinned
URLs; Wikimedia Commons originals; Debian trixie pool (`apt-get download`).

| File | Bytes | SHA-256 |
|---|---:|---|
| `image_classification_mobilenetv2_2022apr.onnx` | 13,964,571 | `c0c3f76d93fa3fd6580652a45618618a220fced18babf65774ed169de0432ad5` |
| `object_detection_yolox_2022nov.onnx` | 35,858,002 | `c5c2d13e59ae883e6af3b45daea64af4833a4951c92d116ec270d9ddbe998063` |
| `face_detection_yunet_2023mar.onnx` | 232,589 | `8f2383e4dd3cfbb4553ea8718107fc0423210dc964f9f4280604804ed2552fa4` |
| `face_recognition_sface_2021dec.onnx` | 38,696,353 | `0ba9fbfa01b5270c96627c4ef784da859931e02f04419c829e83484087c34e79` |
| `text_detection_en_ppocrv3_2023may.onnx` | 2,423,490 | `03f550c6b406fda8bf54bd8327815f6c7e2edd98cea02348c93d879254366587` |
| `text_recognition_CRNN_EN_2021sep.onnx` | 33,823,087 | `a84b1f6e11a65c2d733cb0cc1f014aae3f99051e3f11447dc282faa678eee544` |
| `clip/onnx/vision_model_quantized.onnx` | 89,117,001 | `583fd1110a514667812fee7d684952aaf82a99b959760c8d7dca7e0ab9839299` |
| `clip/onnx/text_model_quantized.onnx` | 64,504,507 | `73baab855d406190da9faa498cfedf65f15cf309f4cc7385b7b032e6d08e5c3a` |
| `clip/tokenizer.json` | 2,224,119 | `f7f3b7af117d467b58374797691a6438d3e6b9e9cef800dfd5dced7f697a90cd` |
| `clip/config.json` | 4,524 | `493ef57ff783e42d1530c91b53469b7fdf8db8a9c1408e86998fcb7899a4f495` |
| `clip/tokenizer_config.json` | 775 | `60ba2912bc6344c94bc16bbdec27fa1209409167b6f2fdf3cfe9e65462ea3967` |
| `clip/vocab.json` | 862,328 | `5047b556ce86ccaf6aa22b3ffccfc52d391ea4accdab9c2f2407da5b742d4363` |
| `clip/merges.txt` | 524,619 | `9fd691f7c8039210e0fced15865466c65820d09b63988b0174bfe25de299051a` |
| `clip/special_tokens_map.json` | 472 | `c4864a9376a8401918425bed71fc14fc0e81f9b59ec45c1cf96cccb2df508eac` |
| `clip/preprocessor_config.json` | 520 | `6f638fb9401a6d6296feff533ee7efe657b787c49f954f82f5906b36ef2a1b1f` |
| Tesseract debs (5) | 4,866,000 total | see `setup_models.py` `TESSERACT_DEB_SHA256` |

Fixture originals: `cat.jpg` (`3/3a/Cat03.jpg`, 279,603 B,
`ec8ff0a6…631`), `face.jpg` (`d/d3/Albert_Einstein_Head.jpg`, 2,309,396 B,
`855317ee…7f8`). Previews: `fixture/manifest.json` (hashes + sizes).

Disk: `/tmp/9drive-real-models/` total **772 MB** (venv-ref 6.8 MB +
uv-cache 375 MB + uv-python 101 MB + models 270 MB + tess-root 14 MB +
dl/debs ~7 MB). Vendored `models/` copy under this directory is another
270 MB, gitignored. Well under the 3 GB budget.

## Exact commands run (offline proof)

```bash
cd 9drive/worker/examples/real_models
export UV_CACHE_DIR=/tmp/9drive-real-models/uv-cache
export UV_PYTHON_INSTALL_DIR=/tmp/9drive-real-models/uv-python
./setup_venv.sh /tmp/9drive-real-models/venv-ref
python3 setup_models.py --models-dir /tmp/9drive-real-models/models \
  --fixture-dir fixture/originals --tesseract-debs /tmp/9drive-real-models/tess-debs
/tmp/9drive-real-models/venv-ref/bin/python build_fixture.py
export NINE_DRIVE_REAL_MODELS_DIR=/tmp/9drive-real-models/models
export NINE_DRIVE_TESSERACT_BIN=/tmp/9drive-real-models/tess-root/usr/bin/tesseract
export NINE_DRIVE_TESSDATA_PREFIX=/tmp/9drive-real-models/tess-root/usr/share/tesseract-ocr/5/tessdata
export LD_LIBRARY_PATH=/tmp/9drive-real-models/tess-root/usr/lib/x86_64-linux-gnu
PYTHONPATH="$PWD/../../:$PWD" /tmp/9drive-real-models/venv-ref/bin/python cli.py
PYTHONPATH="$PWD/../../:$PWD" /tmp/9drive-real-models/venv-ref/bin/python -m unittest tests.test_plugin -v
cd ../../.. && python3 -m unittest discover -s tests   # SDK regression (worker/)
```

## Results (all six tasks, `cli.py` exit 0, SDK `validate_result` passed)

Wall times are cold single-task `cli.py` processes (model load included),
host-dependent; inference itself is ≪1 s per task except CLIP caption.

| Task (fixture) | Result (verbatim, vector heads trimmed) | Cold wall |
|---|---|---:|
| classification (cat) | `Egyptian cat 0.427, tiger cat 0.404, tabby 0.086, lynx 0.066, plastic bag 0.005` | 0.38 s |
| embedding (cat) | 512-d unit vector (‖v‖=1.00000), head `[0.00350, -0.03255, 0.00968, -0.04932, …]` | 1.28 s |
| object_detection (cat) | `cat [0.0031, 0.0153, 0.8144, 0.9785] score 0.888` | 0.84 s |
| face.analysis (face) | 1 face `box [0.302, 0.184, 0.791, 0.675] score 0.902`, 128-d unit vector | 0.49 s |
| ocr (text) | `"HELLO 9DRIVE\nREAL MODEL TEST\n"` (exact, case preserved) | 0.64 s |
| caption (cat) | `"A close-up photo of a cat looking at the camera"` (CLIP retrieval argmax) | 1.21 s |

Second OCR engine (tests only): PP-OCRv3 + CRNN-EN on the same text card →
`hellosdrive realmodeltest` (CRNN-EN charset is `0-9a-z` lowercase-only, so
case/spacing loss is by design; `9` inside `9DRIVE` reads as `s` at 384 px —
documented limitation, not hidden).

Loopback SDK check (fake client → `runner.process_job` → `validate_result`
→ `complete`): all six tasks returned `job completed` with the correct
top-level result key. Existing SDK suite: **10 tests OK**.

## Isolated E2E results

`bash e2e/run.sh real` passed with an external Python worker over HTTPS after
Redis was stopped. The three WebP fixtures were uploaded with separate policies
for cat, face and text. The API re-rendered the previews. SQL assertions on
completed automatic jobs in `ai_jobs.result` verified:

- classification: `labels[0].label` is `animal` with a `cat` child
- embedding: `vector` length 512
- detection: first object labeled `cat`
- face: first face `vector` length 128
- ocr on text image: text contains `HELLO 9DRIVE` and `REAL MODEL TEST`
- caption: caption contains `cat`

Run commands for the harness: see [README](README.md#isolated-upload-to-mysql-test).
Renditions: plugin accepts `preview-384` and `preview-1536` WebP
(`Image.MAX_IMAGE_PIXELS` raised to 64 MP; animated rejected). At 1536 px
the cat fixture classifies as `tiger cat 0.498` (top-1 flips among cat
breeds — assert `cat` substring, not the exact breed).

## Blockers / honest limits

- Caption is **retrieval** over a 7-sentence vendored bank, not generative
  captioning. CLIP scores the text candidates against the preview.
- CRNN-EN alternative OCR is lowercase-only and misreads `9`→`s` on the
  fixture; shipped OCR grant therefore uses Tesseract.
- YuNet fp32 (2023mar) uses fixed input size on OpenCV 5.1 graph engine via
  `setInputSize((w,h))` per preview (probed OK at 288×384, 384×384).
  OpenCV prints a harmless `setPreferableTarget … new graph engine` WARN to
  stderr on DNN loads; results unaffected.
- `tokenizers==1.0.0` removed `Tokenizer.encode`; pinned `0.22.2`.
