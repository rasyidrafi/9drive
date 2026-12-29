# CPU model example

Use [grants.json](grants.json) for the exact task/model/revision combinations. The plugin runs ONNX and Tesseract locally. The caption task retrieves from a fixed bank. [Fixture provenance](fixture/SOURCES.json).

Face analysis requires [the separate EdgeFace export and release gate](FACE_MODELS.md). The example intentionally refuses face jobs while the matching profile-specific ONNX digest is unpinned. `setup_models.py` does not fetch the EdgeFace checkpoint or an ONNX substitute. The local CLI requires the approved V2 descriptor and trusted V2 lock. Register only tasks whose artifacts are ready. Use concurrency 1 and run a single face worker instance per CPU budget.

## Local setup

From the application root, fetch hash-pinned public weights, then run offline using the checked-in fixtures:

```bash
cd worker/examples/real_models

# 1) isolated venv (uv + CPython 3.12, ~360 MB) — no sudo, no system pip
export UV_CACHE_DIR=/tmp/9drive-real-models/uv-cache
export UV_PYTHON_INSTALL_DIR=/tmp/9drive-real-models/uv-python
./setup_venv.sh /tmp/9drive-real-models/venv-ref

# 2) pinned weights and Tesseract debs (extracted, not installed)
python3 setup_models.py \
  --models-dir /tmp/9drive-real-models/models \
  --skip-fixture \
  --tesseract-debs /tmp/9drive-real-models/tess-debs

# 3) run configured tasks offline (add face.analysis only after its release gate)
export NINE_DRIVE_REAL_MODELS_DIR=/tmp/9drive-real-models/models
export NINE_DRIVE_TESSERACT_BIN=/tmp/9drive-real-models/tess-root/usr/bin/tesseract
export NINE_DRIVE_TESSDATA_PREFIX=/tmp/9drive-real-models/tess-root/usr/share/tesseract-ocr/5/tessdata
export LD_LIBRARY_PATH=/tmp/9drive-real-models/tess-root/usr/lib/x86_64-linux-gnu
export OMP_NUM_THREADS=1 OPENBLAS_NUM_THREADS=1 MKL_NUM_THREADS=1 BLIS_NUM_THREADS=1
PYTHONPATH="$PWD/../../:$PWD" /tmp/9drive-real-models/venv-ref/bin/python cli.py \
  --tasks image.classification,image.embedding,image.object_detection,image.ocr,image.caption

# 4) tests
PYTHONPATH="$PWD/../../:$PWD" /tmp/9drive-real-models/venv-ref/bin/python -m unittest tests.test_face_pipeline tests.test_plugin -v
```

For pinned CLIP image embedding, the plugin verifies `clip/onnx/vision_model_quantized.onnx` and `clip/preprocessor_config.json` against the approved profile before creating the embedding session. Install both files using the existing setup profile. Missing files report a temporary failure, and mismatched files fail inference. Embedding does not reuse a caption session and does not need the text tower or tokenizer.

Keep model weights, release locks, credentials and virtual environments out of Git. Build from `9drive/` with `-f worker/Dockerfile.real .` so the build can copy the shared profile manifest. Supply `--build-context weights=/path/to/runtime-weights` and a separate `--build-context release=/trusted/path/to/approved-release`. The `weights` context is for selected runtime artifacts only, never checkpoints, private data, or stale weights. The trusted `release` context supplies only the approved face lock to the image; see [Face model identities and export](FACE_MODELS.md).
