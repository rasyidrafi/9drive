# CPU model example

Use [grants.json](grants.json) for the exact task/model/revision combinations. The plugin runs ONNX and Tesseract locally. The caption task retrieves from a fixed bank. [Fixture provenance](fixture/SOURCES.json).

## Local setup

From the application root, fetch hash-pinned public weights and fixtures, then run offline:

```bash
cd worker/examples/real_models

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

## Isolated upload-to-MySQL test

From `9drive/` with Docker Compose and BuildKit, use a dedicated directory
containing **only** these public weights. It is sent as a build context to
the Docker daemon. No host Python environment or system Tesseract is needed.

```bash
export NINE_DRIVE_REAL_MODELS_DIR="$(mktemp -d)"
python3 worker/examples/real_models/setup_models.py --models-dir "$NINE_DRIVE_REAL_MODELS_DIR" --skip-fixture
bash e2e/run.sh real
```

Keep model weights, credentials and virtual environments out of Git. Only send public weights to the test build context.
