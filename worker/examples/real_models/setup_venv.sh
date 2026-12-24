#!/usr/bin/env bash
# Create the isolated Python 3.12 venv for real_models (models not included).
# Requires: uv (https://docs.astral.sh/uv/) — no sudo, no system pip mutation.
# Usage:  ./setup_venv.sh [VENV_DIR]     (default: /tmp/9drive-real-models/venv-ref)
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
VENV="${1:-/tmp/9drive-real-models/venv-ref}"
export UV_CACHE_DIR="${UV_CACHE_DIR:-/tmp/9drive-real-models/uv-cache}"
export UV_PYTHON_INSTALL_DIR="${UV_PYTHON_INSTALL_DIR:-/tmp/9drive-real-models/uv-python}"
command -v uv >/dev/null || { echo "uv not found; see https://docs.astral.sh/uv/getting-started/installation/" >&2; exit 1; }
uv venv --python 3.12 --seed "$VENV"
uv pip install --python "$VENV/bin/python" -r "$HERE/requirements-real.txt"
"$VENV/bin/python" -c "import onnxruntime, cv2, PIL, numpy, tokenizers; print('ort', onnxruntime.__version__, '| cv2', cv2.__version__, '| PIL', __import__('PIL').__version__, '| numpy', numpy.__version__, '| tokenizers', tokenizers.__version__)"
echo "venv ready: $VENV/bin/python"
